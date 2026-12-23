// Runs on the audio thread: turns microphone samples into 100 ms PCM16 chunks.
class Mic extends AudioWorkletProcessor {
  chunk = new Int16Array(1600);
  used = 0;
  process([[samples]]) {
    for (const s of samples ?? []) {
      this.chunk[this.used++] = Math.max(-1, Math.min(1, s)) * 32767;
      if (this.used === this.chunk.length) {
        this.port.postMessage(this.chunk.slice().buffer);
        this.used = 0;
      }
    }
    return true;
  }
}
registerProcessor('mic', Mic);
