const $ = (id) => document.getElementById(id);
const LABELS = { connecting: 'Opening the CRM…', listening: 'Listening', thinking: 'Thinking', acting: 'Working in the CRM', speaking: 'Speaking', off: 'Ended' };

let socket;
let serverState = 'connecting';

function showState() {
  const state = playing.size && serverState !== 'acting' ? 'speaking' : serverState;
  $('state').dataset.state = state;
  $('state').textContent = LABELS[state];
}

function addLine(kind, who, text) {
  document.querySelector('.partial')?.remove();
  const line = document.createElement('p');
  line.className = kind;
  if (who) line.append(Object.assign(document.createElement('b'), { textContent: who }));
  line.append(text);
  $('log').append(line);
  $('log').scrollTop = $('log').scrollHeight;
}

// --- playback: chunks are scheduled back to back on the audio clock ---
let speaker;
let playAt = 0;
let sentence = 0;
let leftover = new Uint8Array(0); // a network chunk may end in the middle of a sample
const playing = new Set();

function playChunk(bytes) {
  const joined = new Uint8Array(leftover.length + bytes.length);
  joined.set(leftover);
  joined.set(bytes, leftover.length);
  const usable = joined.length - (joined.length % 2);
  leftover = joined.slice(usable);
  if (!usable) return;
  const pcm = new Int16Array(joined.buffer, 0, usable / 2);
  const buffer = speaker.createBuffer(1, pcm.length, 24000);
  buffer.getChannelData(0).set(Float32Array.from(pcm, (v) => v / 32768));
  const source = speaker.createBufferSource();
  source.buffer = buffer;
  source.connect(speaker.destination);
  playAt = Math.max(playAt, speaker.currentTime + 0.03);
  source.start(playAt);
  playAt += buffer.duration;
  playing.add(source);
  source.onended = () => { playing.delete(source); showState(); };
  showState();
}

function finishSentence(id) {
  leftover = new Uint8Array(0);
  // Tell the server once the sentence has really been heard.
  const check = () => {
    if (id < sentence && id <= stoppedAt) return;
    if (speaker.currentTime >= end) socket.send(JSON.stringify({ type: 'played', id }));
    else setTimeout(check, 50);
  };
  const end = playAt;
  check();
}

// --- quick reaction to an interruption ---
// The server needs 0.6 to 0.9 s to recognise words. So pause at once when the
// microphone gets loud, and resume if no words follow (a cough, a door).
let noise = 0.01;
let loudChunks = 0;
let resumeTimer;
function watchLoudness(buffer) {
  const samples = new Int16Array(buffer);
  let sum = 0;
  for (const v of samples) sum += (v / 32768) ** 2;
  const level = Math.sqrt(sum / samples.length);
  const loud = level > Math.max(0.02, noise * 4);
  if (!loud) noise = noise * 0.95 + level * 0.05;
  loudChunks = loud ? loudChunks + 1 : 0;
  if (loudChunks === 2 && playing.size && speaker.state === 'running') {
    speaker.suspend();
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => speaker.resume(), 1300);
  }
}

let stoppedAt = 0;
function stopAudio() {
  stoppedAt = sentence;
  for (const source of playing) { source.onended = null; source.stop(); }
  playing.clear();
  clearTimeout(resumeTimer);
  speaker.resume();
  playAt = 0;
  leftover = new Uint8Array(0);
  showState();
}

// --- microphone ---
async function startMic() {
  const media = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  const context = new AudioContext({ sampleRate: 16000 });
  await context.audioWorklet.addModule('/mic.js');
  const mic = new AudioWorkletNode(context, 'mic');
  mic.port.onmessage = ({ data }) => { watchLoudness(data); if (socket.readyState === WebSocket.OPEN) socket.send(data); };
  context.createMediaStreamSource(media).connect(mic);
  return () => { media.getTracks().forEach((track) => track.stop()); context.close(); };
}

let picture;
function showPicture(bytes) {
  const old = picture;
  picture = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
  $('screen').src = picture;
  $('screen').hidden = false;
  $('intro').hidden = true;
  if (old) URL.revokeObjectURL(old);
}

$('start').onclick = async () => {
  $('start').disabled = true;
  speaker = new AudioContext({ sampleRate: 24000 });
  showState();
  let stopMic = () => {};
  socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/session${location.search}`);
  socket.binaryType = 'arraybuffer';
  socket.onmessage = async ({ data }) => {
    if (data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(data);
      return bytes[0] === 1 ? playChunk(bytes.subarray(1)) : showPicture(bytes.subarray(1));
    }
    const message = JSON.parse(data);
    switch (message.type) {
      case 'ready':
        serverState = 'listening';
        $('text').disabled = $('send').disabled = false;
        try {
          stopMic = await startMic();
        } catch {
          addLine('notice', '', 'The microphone is not available. Allow it in the address bar and reload, or type below.');
          $('text').focus();
        }
        break;
      case 'state': serverState = message.state; break;
      case 'speech_start': sentence = message.id; break;
      case 'speech_end': finishSentence(message.id); break;
      case 'stop_audio': stopAudio(); break;
      case 'line': addLine(message.who, message.who === 'you' ? 'You' : 'Guide', message.text); break;
      case 'partial': addLine('partial', 'You', message.text); break;
      case 'notice': addLine('notice', '', message.text); break;
      case 'ended': addLine('notice', '', message.text); break;
    }
    showState();
  };
  socket.onclose = () => {
    stopMic();
    stopAudio();
    serverState = 'off';
    showState();
    $('text').disabled = $('send').disabled = true;
    addLine('notice', '', 'Disconnected. Reload the page to start again.');
  };
};

$('type').onsubmit = (event) => {
  event.preventDefault();
  const text = $('text').value.trim();
  if (!text) return;
  socket.send(JSON.stringify({ type: 'text', text }));
  $('text').value = '';
};
