'use strict';

/*
 * WebRTC mesh: голос, камеры и трансляция экрана.
 * На каждую пару участников — один RTCPeerConnection («perfect
 * negotiation»). У каждой роли (mic / cam / screen / screenAudio) свой
 * выделенный односторонний транзивер; принимающая сторона определяет роль
 * пришедшей дорожки по карте mid -> label, которая шлётся вместе с SDP.
 *
 * Звук участников играет через обычные <audio>-элементы (в видимом, не
 * display:none, контейнере) — это надёжно работает на iOS/Android.
 * Звук демонстрации — через отдельный <audio> в app.js. WebAudio тут —
 * только для индикации речи и усиления громкости свыше 100%.
 */

const RTC = (() => {
  // iOS особенный: WebAudio для УДАЛЁННЫХ потоков молчит, а element.volume
  // игнорируется. Поэтому усиление >100% и громкую связь там не применяем —
  // только базовое воспроизведение через сам <audio> (вкл/выкл).
  const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  // Сенсорные устройства (телефоны и планшеты, iOS И Android). На них ВООБЩЕ
  // не используем WebAudio: активный AudioContext переводит аудио-сессию в
  // режим «воспроизведение», где системное эхоподавление микрофона
  // отключается → собеседник слышит себя (повторялось и на iPad, и на
  // Android-планшете). Без WebAudio сессия остаётся voice-processing и ОС
  // гасит эхо сама (то же делает звонок в другом мессенджере).
  const IS_TOUCH = (typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches) ||
    'ontouchstart' in window || IS_IOS;
  const NO_WEBAUDIO = IS_TOUCH; // не трогаем WebAudio на сенсорных

  // Несколько STUN от разных провайдеров: Google иногда придушен в части
  // сетей (в т.ч. РФ), Cloudflare/Twilio обычно доступны — берётся первый
  // ответивший, поэтому разнообразие повышает шанс пробить NAT без VPN.
  let iceServers = [{ urls: [
    'stun:stun.l.google.com:19302',
    'stun:stun.cloudflare.com:3478',
  ] }];
  // Единая конфигурация соединений: max-bundle сводит всё медиа на один
  // транспорт (меньше ICE-проверок и портов → быстрее и надёжнее связь,
  // особенно за строгим NAT); пул кандидатов гасит задержку на старте.
  function rtcConfig() {
    return { iceServers, iceCandidatePoolSize: 4, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' };
  }
  // Гонка: соединения могут создаться раньше ответа /ice (тогда без TURN).
  // Поэтому при получении конфигурации применяем её ко ВСЕМ уже созданным
  // соединениям через setConfiguration — чтобы TURN заработал и для них.
  fetch('/ice').then((r) => r.json()).then((j) => {
    if (j && Array.isArray(j.iceServers) && j.iceServers.length) {
      iceServers = j.iceServers;
      for (const p of peers.values()) {
        try { p.pc.setConfiguration(rtcConfig()); } catch {}
      }
    }
  }).catch(() => {});

  const peers = new Map(); // socketId -> peer
  const local = { mic: null, cam: null, screen: null, screenAudio: null };
  // постоянный контейнер исходящей трансляции: стабильный stream id
  // гарантирует, что у зрителей видео и звук всегда попадают в один поток,
  // даже после остановки и повторного запуска демонстрации
  const screenWire = new MediaStream();

  let deafened = false;
  let loudMode = false;     // «громкая связь»: голоса через WebAudio с усилением
  let analyserCtx = null;   // WebAudio: индикация речи + усиление громкой связи
  let selfAnalyser = null;
  let selfSrcNode = null;

  /* Контейнер для аудио-элементов. ВАЖНО: НЕ display:none — на iOS и части
     Android медиа в скрытом через display:none контейнере не проигрывается
     (на ПК играет, поэтому баг и был незаметен). Прячем визуально, но
     оставляем элемент «отрисованным». */
  let audioDock = null;
  function dockEl(el) {
    if (!audioDock) {
      audioDock = document.createElement('div');
      audioDock.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none;z-index:-1;';
      document.body.appendChild(audioDock);
    }
    el.setAttribute('playsinline', '');
    el.playsInline = true;
    audioDock.appendChild(el);
  }

  /* элементы, которым браузер не дал заиграть до жеста пользователя */
  const pendingPlay = new Set();
  function tryPlay(el) {
    const p = el.play();
    if (p) p.then(() => pendingPlay.delete(el)).catch(() => pendingPlay.add(el));
  }
  function flushPending() {
    for (const el of Array.from(pendingPlay)) tryPlay(el);
  }

  /* Разблокировка звука по жесту пользователя. На телефонах звук не
     запускается без касания. На iOS НЕ трогаем AudioContext (см. ниже) —
     просто доигрываем элементы. На остальных: будим AudioContext + «тихий
     буфер». Дёшево — можно на каждый жест. */
  let silentArmed = false;
  function unlockAudio() {
    if (!NO_WEBAUDIO) {
      ensureAnalyserCtx();
      resumeCtx();
      if (analyserCtx && !silentArmed) {
        try {
          const b = analyserCtx.createBuffer(1, 1, 22050);
          const s = analyserCtx.createBufferSource();
          s.buffer = b;
          s.connect(analyserCtx.destination);
          s.start(0);
          silentArmed = true;
        } catch {}
      }
    }
    flushPending();
  }

  /* колбэки наружу */
  const api = {
    onCam: () => {},          // (peerId, stream|null)
    onScreen: () => {},       // (peerId, stream)
    onSpeaking: () => {},     // (peerId | 'self', bool)
    onScreenEnded: () => {},  // локальная трансляция прервана пользователем
    onPeerState: () => {},    // (peerId, 'connected' | 'failed')
  };

  function send(to, data) {
    if (App.socket) App.socket.emit('rtc:signal', { to, data });
  }

  /* ---------- Анализ речи (не влияет на воспроизведение) ---------- */

  function ensureAnalyserCtx() {
    // КЛЮЧЕВОЕ: на ЛЮБОМ сенсорном устройстве (телефон/планшет, iOS и Android)
    // вообще НЕ создаём AudioContext. Активный AudioContext с выводом переводит
    // аудио-сессию в режим «воспроизведение», где системное эхоподавление
    // микрофона ОТКЛЮЧАЕТСЯ — и собеседник в наушниках слышит себя (звук из
    // <audio> ловится его микрофоном без AEC). Без AudioContext сессия остаётся
    // voice-processing, и ОС гасит эхо сама. Звук участников играет через
    // обычные <audio> (надёжно), индикация речи — через getStats.
    if (NO_WEBAUDIO) return;
    if (analyserCtx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try { analyserCtx = new AC(); } catch {}
  }

  function resumeCtx() {
    if (analyserCtx && analyserCtx.state === 'suspended') analyserCtx.resume().catch(() => {});
  }
  ['pointerdown', 'touchstart', 'touchend', 'click', 'keydown'].forEach((ev) =>
    document.addEventListener(ev, unlockAudio, { capture: true, passive: true }));

  function makeAnalyser(stream) {
    ensureAnalyserCtx();
    if (!analyserCtx) return { src: null, analyser: null };
    try {
      const src = analyserCtx.createMediaStreamSource(stream);
      const analyser = analyserCtx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      return { src, analyser };
    } catch { return { src: null, analyser: null }; }
  }

  /* ---------- Воспроизведение голоса ---------- */

  function attachMicAudio(peer, stream) {
    detachMicAudio(peer);
    peer.audioEl = new Audio();
    peer.audioEl.autoplay = true;
    peer.audioEl.srcObject = stream;
    dockEl(peer.audioEl);
    // ВАЖНО (iOS): НЕ подключаем удалённый поток к WebAudio на iOS. Известный
    // баг: createMediaStreamSource на удалённом потоке + активный AudioContext
    // ломают эхоподавление на сенсорных → собеседник слышит СЕБЯ. На сенсорных
    // (телефон/планшет) индикацию речи берём из getStats. На ПК WebAudio-анализ
    // безопасен (нужен и для усиления громкости).
    if (!NO_WEBAUDIO) {
      const a = makeAnalyser(stream);
      peer.srcNode = a.src;
      peer.analyser = a.analyser;
    }
    applyOutput(peer);
    tryPlay(peer.audioEl);
    resumeCtx();
    kickSpeak();
  }

  /* Маршрутизация голоса. КЛЮЧЕВОЕ правило: звук участника играет РОВНО
     через ОДИН путь, иначе две копии одного сигнала с микрозадержкой дают
     «робота»/эхо и эффект «слышу дважды».
       • обычный режим (≤100%, без громкой связи) — через сам <audio>
         (element.volume). Надёжно везде, в т.ч. iOS.
       • усиление >100% или громкая связь — ПОЛНОСТЬЮ через WebAudio-gain,
         а сам <audio> при этом ГЛУШИМ (element.muted = true), чтобы сигнал
         не сложился сам с собой. На iOS WebAudio для удалённых потоков
         молчит, поэтому там остаёмся на element и выше 100% не поднимаем. */
  function applyOutput(peer) {
    const el = peer.audioEl;
    if (!el) return;
    const vol = Math.min(2, Math.max(0, peer.volume));

    if (deafened) {
      el.muted = true;
      if (peer.boost) peer.boost.gain.value = 0;
      return;
    }

    const wantWebAudio = !NO_WEBAUDIO && peer.srcNode && analyserCtx && (vol > 1.001 || loudMode);
    if (wantWebAudio) {
      if (!peer.boost) {
        try {
          peer.boost = analyserCtx.createGain();
          peer.srcNode.connect(peer.boost);
          peer.boost.connect(analyserCtx.destination);
        } catch { peer.boost = null; }
      }
      if (peer.boost) {
        // весь звук — через WebAudio; сам элемент молчит (без удвоения)
        el.muted = true;
        // громкая связь добавляет ~×1.6 поверх выбранной громкости
        peer.boost.gain.value = Math.max(vol, loudMode ? 1 : 0) * (loudMode ? 1.6 : 1);
        resumeCtx();
        return;
      }
    }

    // обычный путь — только сам <audio>
    if (peer.boost) peer.boost.gain.value = 0;
    el.muted = false;
    el.volume = Math.min(1, vol);
  }

  /* Пинг до участника (мс). Раньше брали currentRoundTripTime у любой
     «succeeded» пары — он часто 0 или скачет, отсюда «странные» значения.
     Теперь: находим ВЫБРАННУЮ пару кандидатов (selectedCandidatePairId у
     transport), берём её RTT; если current==0 — усредняем
     totalRoundTripTime/responsesReceived. Дополнительно сглаживаем
     экспоненциально, чтобы цифра не прыгала. */
  async function getPing(id) {
    const p = peers.get(id);
    if (!p) return null;
    try {
      const stats = await p.pc.getStats();
      let selectedId = null;
      const pairs = new Map();
      stats.forEach((r) => {
        if (r.type === 'transport' && r.selectedCandidatePairId) selectedId = r.selectedCandidatePairId;
        if (r.type === 'candidate-pair') pairs.set(r.id, r);
      });
      const pick = (r) => {
        if (!r) return null;
        if (typeof r.currentRoundTripTime === 'number' && r.currentRoundTripTime > 0) return r.currentRoundTripTime;
        if (typeof r.totalRoundTripTime === 'number' && r.responsesReceived > 0) return r.totalRoundTripTime / r.responsesReceived;
        return null;
      };
      let rtt = selectedId ? pick(pairs.get(selectedId)) : null;
      if (rtt == null) {
        // запасной путь: лучшая пара со «succeeded»/nominated
        for (const r of pairs.values()) {
          if (r.nominated || r.state === 'succeeded') {
            const v = pick(r);
            if (v != null && (rtt == null || v < rtt)) rtt = v;
          }
        }
      }
      if (rtt == null) return null;
      const ms = rtt * 1000;
      // экспоненциальное сглаживание (меньше скачков в меню)
      p.pingSmooth = p.pingSmooth == null ? ms : p.pingSmooth * 0.6 + ms * 0.4;
      return Math.round(p.pingSmooth);
    } catch { return null; }
  }

  function detachMicAudio(peer) {
    if (peer.boost) { try { peer.boost.disconnect(); } catch {} peer.boost = null; }
    if (peer.srcNode) { try { peer.srcNode.disconnect(); } catch {} peer.srcNode = null; }
    peer.analyser = null;
    if (peer.audioEl) {
      pendingPlay.delete(peer.audioEl);
      peer.audioEl.srcObject = null;
      peer.audioEl.remove();
      peer.audioEl = null;
    }
    // снять индикатор «говорит», иначе кольцо может «залипнуть» после mute
    const st = speakState.get(peer.id);
    if (st) st.on = false;
    api.onSpeaking(peer.id, false);
  }

  /* ---------- Индикация речи ---------- */

  const speakState = new Map(); // id -> {on, lastLoud}
  const buf = new Uint8Array(512);

  function rms(analyser) {
    analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / buf.length);
  }

  // Обновление состояния «говорит» с гистерезисом (чтобы не мигало).
  function applyLevel(id, loud, now) {
    let st = speakState.get(id);
    if (!st) { st = { on: false, lastLoud: 0 }; speakState.set(id, st); }
    if (loud) st.lastLoud = now;
    const next = loud || (st.on && now - st.lastLoud < 350);
    if (next !== st.on) { st.on = next; api.onSpeaking(id, next); }
  }

  // Уровень удалённого участника без WebAudio-анализатора (iOS) — из getStats.
  async function statsLevel(p, now) {
    try {
      const stats = await p.pc.getStats();
      let lvl = 0;
      stats.forEach((r) => {
        if ((r.type === 'inbound-rtp' && r.kind === 'audio') || r.type === 'track') {
          if (typeof r.audioLevel === 'number') lvl = Math.max(lvl, r.audioLevel);
        }
      });
      applyLevel(p.id, lvl > 0.006, now);
    } catch {}
  }

  // Цикл индикации речи крутится, только когда есть кого слушать.
  let speakTimer = null;
  function hasWork() {
    if (selfAnalyser) return true;
    for (const p of peers.values()) {
      if (p.analyser) return true;
      if (NO_WEBAUDIO && p.audioEl) return true;
    }
    return false;
  }
  function speakTick() {
    const now = Date.now();
    if (selfAnalyser) applyLevel('self', rms(selfAnalyser) > 0.045, now);
    for (const p of peers.values()) {
      if (p.analyser) applyLevel(p.id, rms(p.analyser) > 0.045, now);
      else if (NO_WEBAUDIO && p.audioEl) statsLevel(p, now); // сенсорные: без тапа на удалённый поток
    }
    speakTimer = hasWork() ? setTimeout(speakTick, 150) : null;
  }
  function kickSpeak() { if (!speakTimer) speakTick(); }

  /* ---------- Peer ---------- */

  function currentMidLabels(p) {
    const map = {};
    for (const t of p.pc.getTransceivers()) {
      if (t.mid === null) continue;
      for (const [label, sender] of Object.entries(p.senders)) {
        if (sender && t.sender === sender) map[t.mid] = label;
      }
    }
    return map;
  }

  /* SDP отправляем БЕЗ ручных правок: модификация параметров Opus
     ломала установку соединения в строгих браузерах (Safari, планшеты) —
     отказ на этом этапе убивает и голос, и демку разом. Стандартные
     настройки Opus дают отличное качество без риска. */
  function plainSdp(desc) {
    return { type: desc.type, sdp: desc.sdp };
  }

  function ensurePeer(id) {
    if (id === state.selfId) return null;
    let p = peers.get(id);
    if (p) return p;
    const pc = new RTCPeerConnection(rtcConfig());
    p = {
      id, pc,
      polite: String(state.selfId) > String(id),
      makingOffer: false,
      ignoreOffer: false,
      settingRemoteAnswer: false,
      midLabels: new Map(),
      senders: { mic: null, cam: null, screen: null, screenAudio: null },
      volume: 1,
      audioEl: null, srcNode: null, analyser: null,
      pendingIce: [],
    };
    peers.set(id, p);

    pc.onnegotiationneeded = async () => {
      try {
        p.makingOffer = true;
        await pc.setLocalDescription();
        send(id, { description: plainSdp(pc.localDescription), midLabels: currentMidLabels(p) });
      } catch (e) { console.warn('negotiation', e); }
      finally { p.makingOffer = false; }
    };
    pc.onicecandidate = ({ candidate }) => send(id, { candidate });
    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') pc.restartIce();
    };
    pc.onconnectionstatechange = () => {
      api.onPeerState(id, pc.connectionState);
      if (pc.connectionState === 'failed') {
        try { pc.restartIce(); } catch {}
      }
    };
    pc.ontrack = (ev) => handleTrack(p, ev);

    // КЛЮЧЕВОЙ момент. Каждой роли — свой выделенный ИСХОДЯЩИЙ транзивер
    // (sendonly), созданный заранее в фиксированном порядке. Без этого
    // addTrack переиспользовал входящий транзивер собеседника, и одна
    // m-линия начинала нести РАЗНЫЕ роли в разные стороны — из-за чего
    // голос/камера/демка отвечающей стороны приходили «не туда» или
    // терялись (получатель видел чёрный экран и не слышал собеседника).
    // Отдельные транзиверы гарантируют: одна m-линия = одна роль, одно
    // направление. Они же сразу поднимают соединение (тёплый канал).
    for (const label of ['mic', 'screenAudio', 'cam', 'screen']) {
      const kind = (label === 'cam' || label === 'screen') ? 'video' : 'audio';
      const init = { direction: 'sendonly' };
      // видео и звук демки кладём в один поток — получатель соберёт их
      // в одну дорожку для сцены (картинка + звук вместе)
      if (label === 'screen' || label === 'screenAudio') init.streams = [screenWire];
      const tr = pc.addTransceiver(kind, init);
      p.senders[label] = tr.sender;
    }

    // вставляем уже включённые у нас дорожки
    if (local.mic) { addOrReplace(p, 'mic', local.mic); tuneMicAudio(p); }
    if (local.cam) addOrReplace(p, 'cam', local.cam);
    if (local.screen) {
      addOrReplace(p, 'screen', local.screen);
      if (local.screenAudio) { addOrReplace(p, 'screenAudio', local.screenAudio); tuneScreenAudio(p); }
      tuneScreenSender(p);
    }
    return p;
  }

  // дорожки всегда подменяются на готовых выделенных отправителях —
  // никаких addTrack, чтобы не переиспользовать чужие транзиверы
  function addOrReplace(p, label, track) {
    const sender = p.senders[label];
    if (sender) sender.replaceTrack(track).catch((e) => console.warn('replaceTrack', e));
  }

  /* Голос: поднимаем потолок битрейта Opus до 64 кбит/с (дефолт ~24–32) —
     речь звучит чище и разборчивее. Это потолок, а не пол: на слабом канале
     браузер всё равно снизит. Не правка SDP — безопасно. */
  async function tuneMicAudio(p) {
    const sender = p.senders.mic;
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = 64000;
      await sender.setParameters(params);
    } catch {}
  }

  /* Кодек оставляем по умолчанию (VP8/VP9): принудительный H.264
     на многих видеокартах даёт чёрный экран при захвате экрана —
     это известная особенность Chrome. */
  async function tuneScreenSender(p) {
    const sender = p.senders.screen;
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      // Высокий потолок для чёткого 1080p60: на сильном канале картинка
      // резкая (≈6 Мбит/с на зрителя), а контроль перегрузки на КАЖДОМ
      // соединении сам снизит битрейт для слабого приёмника (планшет/
      // мобильный интернет) — поэтому высокий cap не вредит слабым.
      // Бюджет ~16 Мбит/с делим на число зрителей, зажимаем в [2.5; 9] Мбит/с —
      // эта схема в прошлых версиях давала самую чёткую и стабильную картинку.
      const n = Math.max(1, peers.size);
      params.encodings[0].maxBitrate = Math.min(9000000, Math.max(3000000, Math.floor(16000000 / n)));
      params.encodings[0].maxFramerate = 60;
      // приоритет демки над голосом/камерой по полосе — меньше фризов
      params.encodings[0].priority = 'high';
      params.encodings[0].networkPriority = 'high';
      // НЕ уменьшать разрешение — всегда полноценные 1080p, чтобы картинка была
      // ЧЁТКОЙ, а не мыльной. При нехватке канала браузер снизит кадровую
      // частоту (фильм слегка реже обновляется), но останется резким 1080p.
      params.encodings[0].scaleResolutionDownBy = 1;
      params.degradationPreference = 'maintain-resolution';
      await sender.setParameters(params);
    } catch {}
  }

  /* Звук демонстрации (музыка/фильм) — поднимаем потолок битрейта Opus
     через setParameters (НЕ правка SDP, безопасно для Safari). Дефолтные
     ~32 кбит/с дают «бубнящий» звук на музыке; ~128 кбит/с звучит чисто. */
  async function tuneScreenAudio(p) {
    const sender = p.senders.screenAudio;
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = 192000;
      await sender.setParameters(params);
    } catch {}
  }

  function retuneAll() {
    if (!local.screen) return;
    for (const p of peers.values()) tuneScreenSender(p);
  }

  function handleTrack(p, ev) {
    const label = p.midLabels.get(ev.transceiver.mid) || (ev.track.kind === 'audio' ? 'mic' : 'cam');
    const stream = (ev.streams && ev.streams[0]) || new MediaStream([ev.track]);

    if (label === 'mic') {
      attachMicAudio(p, stream);
      stream.onremovetrack = () => detachMicAudio(p);
    } else if (label === 'cam') {
      api.onCam(p.id, stream);
      stream.onremovetrack = () => api.onCam(p.id, null);
    } else if (label === 'screen' || label === 'screenAudio') {
      // Буфер компенсации джиттера ОДИНАКОВЫЙ для картинки и звука демки
      // (~600 мс): на нестабильном интернете гасит рывки и фризы (есть запас
      // кадров, чтобы пережить просадку канала) И держит звук в синхроне с
      // видео (раньше звук «убегал», т.к. video и audio в разных элементах).
      // Для фильма задержка в полсекунды незаметна. Голос (mic) НЕ трогаем —
      // там важна минимальная задержка для разговора.
      try { if ('jitterBufferTarget' in ev.receiver) ev.receiver.jitterBufferTarget = 600; } catch {}
      api.onScreen(p.id, stream);
      stream.onaddtrack = () => api.onScreen(p.id, stream);
    }
  }

  async function handleSignal(from, data) {
    const p = ensurePeer(from);
    if (!p) return;
    const pc = p.pc;
    try {
      if (data.midLabels) {
        for (const [mid, label] of Object.entries(data.midLabels)) p.midLabels.set(mid, label);
      }
      if (data.description) {
        const desc = data.description;
        const readyForOffer = !p.makingOffer && (pc.signalingState === 'stable' || p.settingRemoteAnswer);
        const collision = desc.type === 'offer' && !readyForOffer;
        p.ignoreOffer = !p.polite && collision;
        if (p.ignoreOffer) return;
        p.settingRemoteAnswer = desc.type === 'answer';
        await pc.setRemoteDescription(desc);
        p.settingRemoteAnswer = false;
        // кандидаты, пришедшие раньше описания, применяем теперь
        while (p.pendingIce.length) {
          const c = p.pendingIce.shift();
          try { await pc.addIceCandidate(c); } catch {}
        }
        if (desc.type === 'offer') {
          await pc.setLocalDescription();
          send(from, { description: plainSdp(pc.localDescription), midLabels: currentMidLabels(p) });
        }
      } else if (data.candidate) {
        if (!pc.remoteDescription) {
          p.pendingIce.push(data.candidate);
        } else {
          try { await pc.addIceCandidate(data.candidate); }
          catch (e) { if (!p.ignoreOffer) console.warn('ice', e); }
        }
      }
    } catch (e) { console.warn('signal', e); }
  }

  function closePeer(id) {
    const p = peers.get(id);
    if (!p) return;
    detachMicAudio(p);
    try { p.pc.close(); } catch {}
    peers.delete(id);
    speakState.delete(id);
    retuneAll();
  }

  function closeAll() {
    for (const id of Array.from(peers.keys())) closePeer(id);
  }

  /* ---------- Локальные медиа ---------- */

  function setMic(track) {
    local.mic = track;
    for (const p of peers.values()) { addOrReplace(p, 'mic', track); if (track) tuneMicAudio(p); }
    // собственный индикатор речи
    if (selfSrcNode) { try { selfSrcNode.disconnect(); } catch {} selfSrcNode = null; selfAnalyser = null; }
    if (track) {
      const a = makeAnalyser(new MediaStream([track]));
      selfSrcNode = a.src;
      selfAnalyser = a.analyser;
      resumeCtx();
      kickSpeak();
    } else {
      api.onSpeaking('self', false);
      const st = speakState.get('self');
      if (st) st.on = false;
    }
  }

  function setCam(track) {
    local.cam = track;
    for (const p of peers.values()) addOrReplace(p, 'cam', track);
  }

  function setScreen(stream) {
    if (stream) {
      const v = stream.getVideoTracks()[0] || null;
      const a = stream.getAudioTracks()[0] || null;
      if (v) { try { v.contentHint = 'motion'; } catch {} }
      if (a) { try { a.contentHint = 'music'; } catch {} }
      local.screen = v;
      local.screenAudio = a;
      // перекладываем дорожки в стабильный контейнер
      screenWire.getTracks().forEach((t) => screenWire.removeTrack(t));
      if (v) screenWire.addTrack(v);
      if (a) screenWire.addTrack(a);
      for (const p of peers.values()) {
        if (v) addOrReplace(p, 'screen', v);
        if (a) addOrReplace(p, 'screenAudio', a);
        tuneScreenSender(p);
        if (a) tuneScreenAudio(p);
      }
      if (v) v.addEventListener('ended', () => api.onScreenEnded());
    } else {
      if (local.screen) { try { local.screen.stop(); } catch {} }
      if (local.screenAudio) { try { local.screenAudio.stop(); } catch {} }
      local.screen = null;
      local.screenAudio = null;
      screenWire.getTracks().forEach((t) => screenWire.removeTrack(t));
      for (const p of peers.values()) {
        addOrReplace(p, 'screen', null);
        addOrReplace(p, 'screenAudio', null);
      }
    }
  }

  function setVolume(id, v) {
    const p = peers.get(id);
    if (!p) return;
    p.volume = Math.min(2, Math.max(0, v)); // 0–200%, как в Discord
    applyOutput(p);
  }

  function setDeafened(b) {
    deafened = b;
    for (const p of peers.values()) applyOutput(p);
  }

  function setLoud(b) {
    loudMode = b;
    ensureAnalyserCtx();
    resumeCtx();
    for (const p of peers.values()) applyOutput(p);
  }

  /* прогрев аудио по жесту пользователя */
  function warmup() {
    unlockAudio();
  }

  return {
    ensurePeer, handleSignal, closePeer, closeAll,
    setMic, setCam, setScreen, setVolume, setDeafened, setLoud, warmup,
    retuneAll, getPing,
    get peerCount() { return peers.size; },
    set onCam(fn) { api.onCam = fn; },
    set onScreen(fn) { api.onScreen = fn; },
    set onSpeaking(fn) { api.onSpeaking = fn; },
    set onScreenEnded(fn) { api.onScreenEnded = fn; },
    set onPeerState(fn) { api.onPeerState = fn; },
  };
})();
