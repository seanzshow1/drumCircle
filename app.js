import { playhtml } from "https://cdn.jsdelivr.net/npm/playhtml@2.13.1/+esm";

const INSTRUMENTS = [
  { id: "djembe-bass", label: "Djembe bass", icon: "🪘", file: "samples/1.mp3" },
  { id: "djembe-tone", label: "Djembe tone", icon: "🪘", file: "samples/2.mp3" },
  { id: "djembe-slap", label: "Djembe slap", icon: "🪘", file: "samples/3.mp3" },
  { id: "conga-low", label: "Low conga", icon: "🪘", file: "samples/4.mp3" },
  { id: "conga-high", label: "High conga", icon: "🪘", file: "samples/5.mp3" },
  { id: "bongo", label: "Bongo", icon: "🥁", file: "samples/6.mp3" },
  { id: "frame-drum", label: "Frame drum", icon: "🥁", file: "samples/7.mp3" },
  { id: "shekere", label: "Shekere", icon: "🪇", file: "samples/8.mp3" },
  { id: "agogo", label: "Agogô bell", icon: "🔔", file: "samples/9.mp3" }
];

const DEFAULT_PATTERN = [true, false, false, false, true, false, false, false];

// Page-data channel names. Everyone on the same URL shares one room, and both
// of these channels are persistent + name-keyed, so every open page reads the
// same values. The transport was already shared this way; now the drums are too.
const ROOM_CHANNEL = "drum-circle-room-v1";
const DRUMS_CHANNEL = "drum-circle-players-v1";

const state = {
  name: localStorage.getItem("drum-circle-name") || "Player",
  instrument: localStorage.getItem("drum-circle-instrument") || INSTRUMENTS[0].id,
  pattern: loadPattern(),
  volume: Number(localStorage.getItem("drum-circle-volume") ?? -3),
  angle: Number(
    localStorage.getItem("drum-circle-angle") ??
    Math.floor(Math.random() * 360)
  ),
  connectedPlayers: new Map(),
  room: {
    tempo: 100,
    playing: false,
    startAt: 0,
    revision: 0
  },
  currentStep: 0,
  audioReady: false,
  patternVisible: false,
  syncingTransport: false
};

const elements = {
  playerName: document.querySelector("#player-name"),
  instrument: document.querySelector("#instrument"),
  volume: document.querySelector("#volume"),
  angle: document.querySelector("#player-angle"),
  angleValue: document.querySelector("#player-angle-value"),
  sequencer: document.querySelector("#sequencer"),
  patternEditor: document.querySelector("#pattern-editor"),
  patternToggle: document.querySelector("#pattern-toggle"),
  clearPattern: document.querySelector("#clear-pattern"),
  patternSummary: document.querySelector("#pattern-summary"),
  playButton: document.querySelector("#play-button"),
  tempo: document.querySelector("#tempo"),
  tempoValue: document.querySelector("#tempo-value"),
  players: document.querySelector("#players"),
  currentStep: document.querySelector("#current-step"),
  audioStatus: document.querySelector("#audio-status"),
  connectionStatus: document.querySelector("#connection-status"),
  playerTitle: document.querySelector("#player-title"),
  roomLabel: document.querySelector("#room-label"),
  playerCount: document.querySelector("#player-count"),
  centrePulse: document.querySelector(".centre-pulse")
};

let samplePlayers = {};
let sequence = null;
let roomChannel = null;   // page data: shared transport (tempo / play / start)
let drumsChannel = null;  // page data: shared map of { [playerId]: drum }
let myId = null;          // my stable presence id, the key others also see me by
let unsubscribeRoom = null;
let unsubscribeDrums = null;
let unsubscribePresence = null;
let lastAppliedRevision = -1;

function loadPattern() {
  try {
    const stored = JSON.parse(localStorage.getItem("drum-circle-pattern"));
    if (Array.isArray(stored) && stored.length === 8) {
      return stored.map(Boolean);
    }
  } catch {
    // Ignore invalid local data.
  }
  return [...DEFAULT_PATTERN];
}

function savePreferences() {
  localStorage.setItem("drum-circle-name", state.name);
  localStorage.setItem("drum-circle-instrument", state.instrument);
  localStorage.setItem("drum-circle-pattern", JSON.stringify(state.pattern));
  localStorage.setItem("drum-circle-volume", String(state.volume));
  localStorage.setItem("drum-circle-angle", String(state.angle));
}

function getInstrument(id) {
  return INSTRUMENTS.find((instrument) => instrument.id === id) ?? INSTRUMENTS[0];
}

function createInstrumentOptions() {
  for (const instrument of INSTRUMENTS) {
    const option = document.createElement("option");
    option.value = instrument.id;
    option.textContent = instrument.label;
    elements.instrument.append(option);
  }

  elements.instrument.value = state.instrument;
}

function createSequencer() {
  elements.sequencer.replaceChildren();

  state.pattern.forEach((active, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "step";
    button.textContent = String(index + 1);
    button.setAttribute("aria-pressed", String(active));
    button.setAttribute("aria-label", `Toggle step ${index + 1}`);
    button.classList.toggle("is-on", active);

    button.addEventListener("click", () => {
      state.pattern[index] = !state.pattern[index];
      button.classList.toggle("is-on", state.pattern[index]);
      button.setAttribute("aria-pressed", String(state.pattern[index]));
      savePreferences();
      publishMyDrum();
      renderPatternSummary();
    });

    elements.sequencer.append(button);
  });

  renderCurrentStep();
  renderPatternSummary();
}

function renderPatternSummary() {
  const hits = state.pattern.filter(Boolean).length;
  const noun = hits === 1 ? "hit" : "hits";
  elements.patternSummary.textContent = hits === 0
    ? "Empty loop"
    : `${hits} ${noun} in the eight-step loop`;
}

function togglePatternEditor() {
  state.patternVisible = !state.patternVisible;
  elements.patternEditor.hidden = !state.patternVisible;
  elements.patternToggle.textContent = state.patternVisible ? "Hide pattern" : "Show pattern";
  elements.patternToggle.setAttribute("aria-expanded", String(state.patternVisible));
}

function clearPattern() {
  state.pattern = Array(8).fill(false);
  savePreferences();
  publishMyDrum();
  createSequencer();
}

// -----------------------------------------------------------------------------
// Shared drum state (page data) + liveness (presence)
// -----------------------------------------------------------------------------

// The drum I broadcast to the shared map. Plain JSON only (Yjs-backed).
function myDrumValue() {
  return {
    name: state.name,
    instrument: state.instrument,
    pattern: [...state.pattern],
    volume: state.volume,
    angle: state.angle,
    lastSeen: Date.now()
  };
}

// My stable id is the key my own presence entry uses; remote peers key me by
// the same id, so it lines up with the drums map.
function resolveMyId() {
  try {
    const presences = playhtml.presence.getPresences();
    for (const [id, view] of presences) {
      if (view.isMe) return id;
    }
    const identity = playhtml.presence.getMyIdentity?.();
    if (identity?.publicKey) return identity.publicKey;
  } catch {
    // fall through
  }
  return `local-${Math.random().toString(36).slice(2)}`;
}

// Which player ids are connected right now. Presence drops an id when its owner
// disconnects, which is what makes playback live-only.
function readLiveIds() {
  const ids = new Set();
  try {
    for (const id of playhtml.presence.getPresences().keys()) {
      ids.add(id);
    }
  } catch {
    // presence not ready yet
  }
  if (myId) ids.add(myId);
  return ids;
}

// Write my drum into the shared map. Only ever touches my own key.
function publishMyDrum() {
  if (!drumsChannel || !myId) return;
  drumsChannel.setData((draft) => {
    draft[myId] = myDrumValue();
  });
}

// Rebuild the set of audible players: every drum in the shared map whose owner
// is currently connected. This runs on any content change (someone edited a
// pattern) and on any presence change (someone joined or left).
function rebuildConnectedPlayers() {
  const drums = drumsChannel?.getData() ?? {};
  const live = readLiveIds();
  const players = new Map();

  for (const id of Object.keys(drums)) {
    const drum = drums[id];
    if (!drum) continue;          // skip tombstones (players who left)
    if (!live.has(id)) continue;  // skip drums whose owner is not connected

    players.set(id, {
      id,
      isMe: id === myId,
      name: String(drum.name || "Player").slice(0, 24),
      instrument: getInstrument(drum.instrument).id,
      pattern: normalisePattern(drum.pattern),
      volume: clamp(Number(drum.volume ?? -3), -24, 3),
      angle: normaliseAngle(drum.angle)
    });
  }

  // Safety net: make sure I always hear myself even if my write has not yet
  // round-tripped through the shared map.
  if (myId && live.has(myId) && !players.has(myId)) {
    players.set(myId, {
      id: myId,
      isMe: true,
      name: state.name,
      instrument: getInstrument(state.instrument).id,
      pattern: normalisePattern(state.pattern),
      volume: clamp(Number(state.volume), -24, 3),
      angle: normaliseAngle(state.angle)
    });
  }

  state.connectedPlayers = players;
  renderPlayers();
}

function normalisePattern(pattern) {
  if (!Array.isArray(pattern)) return [...DEFAULT_PATTERN];
  return Array.from({ length: 8 }, (_, index) => Boolean(pattern[index]));
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function normaliseAngle(value) {
  const angle = Number(value);
  if (!Number.isFinite(angle)) return 0;
  return ((angle % 360) + 360) % 360;
}

async function loadSamples() {
  if (state.audioReady) return;

  elements.audioStatus.textContent = "Loading samples…";
  elements.audioStatus.className = "status";

  const entries = await Promise.all(
    INSTRUMENTS.map(async (instrument) => {
      const player = new Tone.Player({
        url: instrument.file,
        fadeOut: 0.03
      }).toDestination();

      try {
        await player.load(instrument.file);
      } catch (error) {
        console.error(`Could not load ${instrument.file}`, error);
      }

      return [instrument.id, player];
    })
  );

  samplePlayers = Object.fromEntries(entries);
  await Tone.loaded();

  const failed = INSTRUMENTS.filter(({ id }) => !samplePlayers[id]?.loaded);
  if (failed.length > 0) {
    elements.audioStatus.textContent = `${failed.length} sample(s) missing`;
    elements.audioStatus.className = "status bad";
  } else {
    elements.audioStatus.textContent = "Audio ready";
    elements.audioStatus.className = "status good";
  }

  state.audioReady = true;
  setUpSequence();
}

function triggerPlayer(player, time) {
  const sample = samplePlayers[player.instrument];
  if (!sample?.loaded) return;

  sample.volume.value = player.volume;
  sample.start(time);
}

function nearestPatternStep() {
  const transport = Tone.getTransport();
  const eighthNoteSeconds = (60 / state.room.tempo) / 2;
  if (!Number.isFinite(eighthNoteSeconds) || eighthNoteSeconds <= 0) {
    return state.currentStep;
  }

  const stepPosition = transport.seconds / eighthNoteSeconds;
  return ((Math.round(stepPosition) % 8) + 8) % 8;
}

async function handleDrumPadPress(player, card) {
  try {
    await unlockAudio();

    // A local gesture is also the safe point to catch up with a circle that
    // another participant started before this browser's audio was unlocked.
    if (state.room.playing && Tone.getTransport().state !== "started") {
      await synchroniseTransport();
    }

    triggerPlayer(player, Tone.now());
    card.classList.remove("is-hit");
    void card.offsetWidth;
    card.classList.add("is-hit");
    window.setTimeout(() => card.classList.remove("is-hit"), 160);

    // Everyone's pad can be auditioned. Only the owner can write that player's
    // shared pattern, and only while the transport gives us a step to quantise to.
    if (player.isMe && state.room.playing) {
      const step = nearestPatternStep();
      if (!state.pattern[step]) {
        state.pattern[step] = true;
        savePreferences();
        publishMyDrum();
        createSequencer();
      }
    }
  } catch (error) {
    console.error(error);
    elements.audioStatus.textContent = "Audio failed";
    elements.audioStatus.className = "status bad";
  }
}

function playStep(time, step) {
  // Every connected drum contributes to the sound on every page.
  for (const player of state.connectedPlayers.values()) {
    if (player.pattern[step]) {
      triggerPlayer(player, time);
    }
  }

  Tone.getDraw().schedule(() => {
    state.currentStep = step;
    renderCurrentStep();
    renderPlayers();
  }, time);
}

function setUpSequence() {
  if (sequence) return;

  sequence = new Tone.Sequence(
    (time, step) => playStep(time, step),
    [0, 1, 2, 3, 4, 5, 6, 7],
    "8n"
  ).start(0);

  const transport = Tone.getTransport();
  transport.loop = true;
  transport.loopStart = 0;
  transport.loopEnd = "1m";
  transport.bpm.value = state.room.tempo;
}

async function unlockAudio() {
  await Tone.start();
  await loadSamples();
}

async function requestSharedPlayback() {
  try {
    await unlockAudio();

    const nextPlaying = !state.room.playing;
    const now = Date.now();

    roomChannel.setData((draft) => {
      draft.playing = nextPlaying;
      draft.startAt = nextPlaying ? now + 700 : 0;
      draft.revision = Number(draft.revision || 0) + 1;
    });
  } catch (error) {
    console.error(error);
    elements.audioStatus.textContent = "Audio failed";
    elements.audioStatus.className = "status bad";
  }
}

function applyRoomData(data) {
  const nextRoom = {
    tempo: clamp(Number(data?.tempo ?? 100), 70, 150),
    playing: Boolean(data?.playing),
    startAt: Number(data?.startAt ?? 0),
    revision: Number(data?.revision ?? 0)
  };

  state.room = nextRoom;
  elements.tempo.value = String(nextRoom.tempo);
  elements.tempoValue.textContent = `${nextRoom.tempo} BPM`;

  const transport = Tone.getTransport();
  transport.bpm.rampTo(nextRoom.tempo, 0.08);

  renderTransportButton();

  if (nextRoom.revision !== lastAppliedRevision) {
    lastAppliedRevision = nextRoom.revision;
    synchroniseTransport().catch(console.error);
  }
}

async function synchroniseTransport() {
  if (state.syncingTransport) return;
  state.syncingTransport = true;

  const revision = state.room.revision;
  const startAt = state.room.startAt;

  try {
    const transport = Tone.getTransport();

    if (!state.room.playing) {
      transport.stop();
      transport.position = 0;
      state.currentStep = 0;
      renderCurrentStep();
      return;
    }

    // Browsers will not reliably unlock an AudioContext in response to a remote
    // data event. A drum-pad or Start-circle click performs the unlock instead.
    if (Tone.getContext().state !== "running") {
      elements.audioStatus.textContent = "Tap a drum to join audio";
      elements.audioStatus.className = "status";
      return;
    }

    await loadSamples();

    // Do not allow an older async sync operation to restart a transport after a
    // newer stop/start revision arrived while samples were loading.
    if (revision !== state.room.revision || startAt !== state.room.startAt || !state.room.playing) {
      return;
    }

    const delaySeconds = Math.max(0, (startAt - Date.now()) / 1000);
    const elapsedSeconds = Math.max(0, (Date.now() - startAt) / 1000);
    const loopSeconds = (60 / state.room.tempo) * 4;
    const offsetSeconds = elapsedSeconds % loopSeconds;

    transport.stop();
    transport.seconds = offsetSeconds;
    transport.start(`+${delaySeconds}`);
  } finally {
    state.syncingTransport = false;
  }
}

function updateTempo(value) {
  const tempo = clamp(Number(value), 70, 150);
  elements.tempoValue.textContent = `${tempo} BPM`;

  roomChannel.setData((draft) => {
    draft.tempo = tempo;
    draft.revision = Number(draft.revision || 0) + 1;

    if (draft.playing) {
      draft.startAt = Date.now() + 500;
    }
  });
}

function renderTransportButton() {
  elements.playButton.textContent = state.room.playing ? "Stop circle" : "Start circle";
  elements.playButton.classList.toggle("is-playing", state.room.playing);
  elements.centrePulse.classList.toggle("is-playing", state.room.playing);
}

function renderCurrentStep() {
  elements.currentStep.textContent = String(state.currentStep + 1);

  [...elements.sequencer.children].forEach((button, index) => {
    button.classList.toggle(
      "is-current",
      index === state.currentStep && state.room.playing
    );
  });
}

function renderPlayers() {
  elements.players.replaceChildren();

  const circlePlayers = [...state.connectedPlayers.values()]
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));

  if (elements.playerCount) {
    const noun = circlePlayers.length === 1 ? "player" : "players";
    elements.playerCount.textContent = `${circlePlayers.length} ${noun} connected`;
  }

  circlePlayers.forEach((player) => {
    const instrument = getInstrument(player.instrument);
    const angleDegrees = normaliseAngle(player.angle);
    const angleRadians = (angleDegrees - 90) * Math.PI / 180;

    const x = 50 + Math.cos(angleRadians) * 40;
    const y = 50 + Math.sin(angleRadians) * 40;

    const card = document.createElement("button");
    card.type = "button";
    card.className = "player-card";
    card.dataset.playerId = String(player.id);
    card.dataset.angle = String(angleDegrees);
    card.style.left = `${x}%`;
    card.style.top = `${y}%`;
    card.style.zIndex = player.isMe ? "3" : "1";
    card.classList.toggle("is-me", player.isMe);
    card.classList.toggle(
      "is-active",
      Boolean(player.pattern[state.currentStep]) && state.room.playing
    );

    card.setAttribute(
      "aria-label",
      player.isMe
        ? `Play ${instrument.label}. While the circle is running, this records a hit into your pattern.`
        : `Play ${player.name}'s ${instrument.label}`
    );

    card.innerHTML = `
      <span class="icon" aria-hidden="true">${instrument.icon}</span>
      <strong>${escapeHtml(player.name)}${player.isMe ? " · you" : ""}</strong>
      <span class="instrument-name">${instrument.label}</span>
      <span class="tap-label">${player.isMe ? "tap · play + record" : "tap · play"}</span>
    `;

    card.addEventListener("pointerdown", (event) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      handleDrumPadPress(player, card);
    });
    card.addEventListener("click", (event) => {
      // Keyboard activation produces click.detail === 0. Pointer activation has
      // already fired on pointerdown, so do not play the drum twice.
      if (event.detail === 0) handleDrumPadPress(player, card);
    });

    elements.players.append(card);
  });
}

function renderLocalIdentity() {
  elements.playerName.value = state.name;
  elements.instrument.value = state.instrument;
  elements.volume.value = String(state.volume);
  if (elements.angle) elements.angle.value = String(state.angle);
  if (elements.angleValue) elements.angleValue.textContent = `${Math.round(state.angle)}°`;
  elements.playerTitle.textContent = `${state.name} · ${getInstrument(state.instrument).label}`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

// Some layouts drop the optional status labels (connection, room, angle). Writing
// to a missing element throws, so all optional writes go through this guard.
function setStatus(el, text, className) {
  if (!el) return;
  el.textContent = text;
  if (className !== undefined) el.className = className;
}

function bindEvents() {
  elements.playerName.addEventListener("input", (event) => {
    state.name = event.target.value.trim() || "Player";
    renderLocalIdentity();
    savePreferences();
    publishMyDrum();
  });

  elements.instrument.addEventListener("change", (event) => {
    state.instrument = event.target.value;
    renderLocalIdentity();
    savePreferences();
    publishMyDrum();
  });

  elements.volume.addEventListener("input", (event) => {
    state.volume = clamp(Number(event.target.value), -24, 3);
    savePreferences();
    publishMyDrum();
  });

  if (elements.angle) {
    elements.angle.addEventListener("input", (event) => {
      state.angle = normaliseAngle(event.target.value);
      if (elements.angleValue) {
        elements.angleValue.textContent = `${Math.round(state.angle)}°`;
      }
      savePreferences();
      publishMyDrum();
    });
  }

  elements.tempo.addEventListener("change", (event) => {
    updateTempo(event.target.value);
  });

  elements.playButton.addEventListener("click", requestSharedPlayback);
  elements.patternToggle.addEventListener("click", togglePatternEditor);
  elements.clearPattern.addEventListener("click", clearPattern);
  window.addEventListener("resize", renderPlayers);
}

async function start() {
  createInstrumentOptions();
  createSequencer();
  renderLocalIdentity();
  renderCurrentStep();
  bindEvents();

  setStatus(elements.connectionStatus, "Connecting");
  setStatus(elements.roomLabel, "Joining shared room…");

  playhtml.init({ cursors: { enabled: true } });
  await playhtml.ready;

  // Resolve my stable id first; every shared write keys off it.
  myId = resolveMyId();

  // Shared transport (unchanged) and the new shared drums map. Both are
  // page-level data, so every page on this URL reads the same values.
  roomChannel = playhtml.createPageData(ROOM_CHANNEL, {
    tempo: 100,
    playing: false,
    startAt: 0,
    revision: 0
  });
  drumsChannel = playhtml.createPageData(DRUMS_CHANNEL, {});

  unsubscribeRoom = roomChannel.onUpdate(applyRoomData);
  applyRoomData(roomChannel.getData());

  // Announce that I am live, then publish my drum into the shared map.
  playhtml.presence.setMyPresence("drum", { live: true });
  publishMyDrum();

  // Rebuild audible players whenever the shared drums change (content) or when
  // anyone joins or leaves (liveness).
  unsubscribeDrums = drumsChannel.onUpdate(rebuildConnectedPlayers);
  unsubscribePresence = playhtml.presence.onPresenceChange("drum", () => {
    rebuildConnectedPlayers();
  });
  rebuildConnectedPlayers();

  setStatus(elements.connectionStatus, "Connected", "status good");
  setStatus(elements.roomLabel, `Room: ${playhtml.roomId || window.location.pathname}`);
  elements.playButton.disabled = false;
}

window.addEventListener("beforeunload", () => {
  try {
    // Tombstone my drum so I disappear immediately for others, and clear my
    // liveness. Even without this, presence dropping my id stops my drum.
    if (drumsChannel && myId) {
      drumsChannel.setData((draft) => {
        draft[myId] = null;
      });
    }
    playhtml.presence.setMyPresence("drum", null);
    unsubscribePresence?.();
    unsubscribeDrums?.();
    unsubscribeRoom?.();
    roomChannel?.destroy();
    drumsChannel?.destroy();
  } catch {
    // Browser teardown is best-effort.
  }
});

start().catch((error) => {
  console.error(error);
  setStatus(elements.connectionStatus, "Connection failed", "status bad");
  setStatus(elements.roomLabel, "Could not join the shared room");
});
