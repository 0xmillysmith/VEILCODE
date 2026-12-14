export type GameSound =
  | "select"
  | "remove"
  | "complete"
  | "lock"
  | "encrypted"
  | "feedback"
  | "your-turn"
  | "opponent-turn"
  | "win"
  | "lose"
  | "draw";

const MUSIC_PATTERN = [220, 261.63, 329.63, 293.66, 392, 329.63, 261.63, 293.66];

export class GameAudio {
  private context: AudioContext | undefined;
  private effectsGain: GainNode | undefined;
  private musicGain: GainNode | undefined;
  private musicFilter: BiquadFilterNode | undefined;
  private padNodes: OscillatorNode[] = [];
  private musicTimer: number | undefined;
  private musicStep = 0;
  private musicEnabled = false;
  private effectsEnabled = true;
  private musicVolume = 0.18;
  private pageVisible = !document.hidden;

  async unlock() {
    const context = this.getContext();
    if (context.state === "suspended") await context.resume();
    if (this.musicEnabled && this.pageVisible) this.startMusic();
  }

  setEffectsEnabled(enabled: boolean) {
    this.effectsEnabled = enabled;
    if (this.effectsGain && this.context) {
      this.effectsGain.gain.setTargetAtTime(enabled ? 0.72 : 0, this.context.currentTime, 0.035);
    }
  }

  async setMusicEnabled(enabled: boolean) {
    this.musicEnabled = enabled;
    if (!enabled) {
      this.fadeMusic(0);
      this.stopSequence();
      return;
    }
    if (!this.pageVisible) return;

    const context = this.getContext();
    this.ensureMusicGraph(context);
    if (context.state === "suspended") await context.resume();
    this.fadeMusic(this.musicVolume);
    this.startSequence();
  }

  setMusicVolume(volume: number) {
    this.musicVolume = Math.max(0, Math.min(1, volume));
    if (this.musicEnabled && this.pageVisible) this.fadeMusic(this.musicVolume);
  }

  setPageVisible(visible: boolean) {
    this.pageVisible = visible;
    if (!visible) {
      this.fadeMusic(0);
      this.stopSequence();
    } else if (this.musicEnabled) {
      void this.setMusicEnabled(true).catch((cause: unknown) =>
        console.warn("Could not resume VEILCODE ambience.", cause),
      );
    }
  }

  play(sound: GameSound, symbolIndex = 0) {
    const context = this.context;
    const destination = this.effectsGain;
    if (!this.effectsEnabled || !context || !destination || context.state === "closed") return;

    const base = 285 + Math.max(0, Math.min(5, symbolIndex)) * 37;
    switch (sound) {
      case "select":
        this.playTone(base, 0.11, 0.105, symbolIndex % 2 === 0 ? "sine" : "triangle", 0, destination);
        break;
      case "remove":
        this.playTone(base * 0.72, 0.16, 0.075, "triangle", 0, destination, base * 0.48);
        break;
      case "complete":
        this.playChord([523.25, 659.25, 783.99], 0.2, 0.075, destination);
        break;
      case "lock":
        this.playChord([196, 293.66], 0.14, 0.08, destination);
        break;
      case "encrypted":
        this.playSequence([392, 587.33, 783.99], 0.09, 0.065, destination);
        break;
      case "feedback":
        this.playChord([659.25, 880], 0.14, 0.065, destination);
        break;
      case "your-turn":
        this.playSequence([659.25, 880], 0.15, 0.095, destination);
        break;
      case "opponent-turn":
        this.playSequence([440, 349.23], 0.18, 0.07, destination);
        break;
      case "win":
        this.playSequence([523.25, 659.25, 783.99, 1046.5], 0.17, 0.09, destination);
        break;
      case "lose":
        this.playSequence([440, 349.23, 293.66], 0.21, 0.08, destination);
        break;
      case "draw":
        this.playChord([349.23, 440], 0.26, 0.07, destination);
        break;
    }
  }

  dispose() {
    this.stopSequence();
    for (const oscillator of this.padNodes) {
      try {
        oscillator.stop();
      } catch {
        // Oscillators already stopped by a browser lifecycle event need no further cleanup.
      }
      oscillator.disconnect();
    }
    this.padNodes = [];
    if (this.context && this.context.state !== "closed") void this.context.close();
    this.context = undefined;
  }

  private getContext() {
    if (this.context && this.context.state !== "closed") return this.context;
    if (typeof window.AudioContext === "undefined") {
      throw new Error("Web Audio is not available in this browser.");
    }
    this.context = new window.AudioContext();
    this.effectsGain = this.context.createGain();
    this.effectsGain.gain.value = this.effectsEnabled ? 0.72 : 0;
    this.effectsGain.connect(this.context.destination);
    return this.context;
  }

  private ensureMusicGraph(context: AudioContext) {
    if (this.musicGain) return;
    this.musicGain = context.createGain();
    this.musicGain.gain.value = 0;
    this.musicFilter = context.createBiquadFilter();
    this.musicFilter.type = "lowpass";
    this.musicFilter.frequency.value = 1250;
    this.musicFilter.Q.value = 0.55;
    this.musicFilter.connect(this.musicGain);
    this.musicGain.connect(context.destination);

    for (const [frequency, waveform, level] of [
      [55, "sine", 0.56],
      [110, "triangle", 0.17],
      [164.81, "sine", 0.13],
      [220, "sine", 0.06],
    ] as const) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = waveform;
      oscillator.frequency.value = frequency;
      gain.gain.value = level;
      oscillator.connect(gain);
      gain.connect(this.musicFilter);
      oscillator.start();
      this.padNodes.push(oscillator);
    }
  }

  private fadeMusic(target: number) {
    if (!this.context || !this.musicGain) return;
    const now = this.context.currentTime;
    const parameter = this.musicGain.gain;
    parameter.cancelScheduledValues(now);
    parameter.setValueAtTime(parameter.value, now);
    parameter.linearRampToValueAtTime(target, now + 0.9);
  }

  private startMusic() {
    if (!this.context || !this.pageVisible || !this.musicEnabled) return;
    this.ensureMusicGraph(this.context);
    this.fadeMusic(this.musicVolume);
    this.startSequence();
  }

  private startSequence() {
    if (this.musicTimer !== undefined || !this.musicGain || !this.context) return;
    this.musicStep = 0;
    this.playMusicNote();
    this.musicTimer = window.setInterval(() => this.playMusicNote(), 1_250);
  }

  private stopSequence() {
    if (this.musicTimer !== undefined) {
      window.clearInterval(this.musicTimer);
      this.musicTimer = undefined;
    }
  }

  private playMusicNote() {
    if (!this.context || !this.musicGain || !this.musicEnabled || !this.pageVisible) return;
    const context = this.context;
    const now = context.currentTime;
    const oscillator = context.createOscillator();
    const envelope = context.createGain();
    oscillator.type = "sine";
    oscillator.frequency.value = MUSIC_PATTERN[this.musicStep % MUSIC_PATTERN.length] ?? 220;
    envelope.gain.setValueAtTime(0.0001, now);
    envelope.gain.linearRampToValueAtTime(0.045, now + 0.09);
    envelope.gain.exponentialRampToValueAtTime(0.0001, now + 1.15);
    oscillator.connect(envelope);
    envelope.connect(this.musicGain);
    oscillator.start(now);
    oscillator.stop(now + 1.2);
    this.musicStep += 1;
  }

  private playTone(
    frequency: number,
    duration: number,
    volume: number,
    waveform: OscillatorType,
    delay: number,
    destination: AudioNode,
    endFrequency = frequency,
  ) {
    if (!this.context) return;
    const now = this.context.currentTime + delay;
    const oscillator = this.context.createOscillator();
    const envelope = this.context.createGain();
    oscillator.type = waveform;
    oscillator.frequency.setValueAtTime(frequency, now);
    oscillator.frequency.linearRampToValueAtTime(endFrequency, now + duration);
    envelope.gain.setValueAtTime(0.0001, now);
    envelope.gain.linearRampToValueAtTime(volume, now + Math.min(0.025, duration * 0.2));
    envelope.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    oscillator.connect(envelope);
    envelope.connect(destination);
    oscillator.start(now);
    oscillator.stop(now + duration + 0.01);
  }

  private playChord(frequencies: number[], duration: number, volume: number, destination: AudioNode) {
    frequencies.forEach((frequency, index) =>
      this.playTone(frequency, duration, volume, "sine", index * 0.035, destination),
    );
  }

  private playSequence(frequencies: number[], duration: number, volume: number, destination: AudioNode) {
    frequencies.forEach((frequency, index) =>
      this.playTone(frequency, duration, volume, "triangle", index * duration * 0.82, destination),
    );
  }
}
