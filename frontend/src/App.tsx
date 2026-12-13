import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useAccount,
  useChainId,
  useConnect,
  useDisconnect,
  usePublicClient,
  useSwitchChain,
  useWriteContract,
} from "wagmi";
import { decodeEventLog, isAddress, type Address, type Hex } from "viem";
import { sepolia } from "viem/chains";
import { gameAbi } from "./abi";
import { decryptFeedback, decryptPublic, encryptCode } from "./fhe";

const SYMBOLS = ["◈", "⬡", "△", "✦", "◉", "✧"];
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const envAddress = import.meta.env.VITE_VEILCODE_ADDRESS;
const contractAddress = envAddress && isAddress(envAddress) ? envAddress : undefined;

type MatchData = {
  playerA: Address;
  playerB: Address;
  currentTurn: Address;
  winner: Address;
  createdAt: bigint;
  completedAt: bigint;
  attemptsA: number;
  attemptsB: number;
  status: number;
};

type GuessRow = {
  guess: number[];
  attempt: number;
  exact?: number;
  wrong?: number;
};

type Room = {
  id: bigint;
  creator: Address;
};

function shortAddress(address?: string) {
  return address ? `${address.slice(0, 6)}…${address.slice(-4)}` : "Not connected";
}

function playTurnAlert(context: AudioContext) {
  const start = context.currentTime;
  [660, 880].forEach((frequency, index) => {
    const oscillator = context.createOscillator();
    const volume = context.createGain();
    const noteStart = start + index * 0.16;
    oscillator.type = "sine";
    oscillator.frequency.value = frequency;
    volume.gain.setValueAtTime(0.0001, noteStart);
    volume.gain.exponentialRampToValueAtTime(0.12, noteStart + 0.025);
    volume.gain.exponentialRampToValueAtTime(0.0001, noteStart + 0.32);
    oscillator.connect(volume);
    volume.connect(context.destination);
    oscillator.start(noteStart);
    oscillator.stop(noteStart + 0.34);
  });
}

function getHistoryKey(matchId: bigint, address: Address) {
  return `veilcode:history:${matchId}:${address.toLowerCase()}`;
}

function loadHistory(matchId: bigint | null, address?: Address): GuessRow[] {
  if (!matchId || !address) return [];
  const saved = localStorage.getItem(getHistoryKey(matchId, address));
  if (!saved) return [];
  try {
    const data: unknown = JSON.parse(saved);
    if (!Array.isArray(data)) throw new Error("Stored match history is malformed.");
    return data as GuessRow[];
  } catch (error) {
    console.error("Could not read local guess history.", error);
    return [];
  }
}

export default function App() {
  const { address: walletAddress, isConnected } = useAccount();
  const chainId = useChainId();
  const { connect, connectors, isPending: connecting } = useConnect();
  const { disconnect } = useDisconnect();
  const { switchChain, isPending: switching } = useSwitchChain();
  const publicClient = usePublicClient({ chainId: sepolia.id });
  const { writeContractAsync, isPending: writing } = useWriteContract();

  const [matchId, setMatchId] = useState<bigint | null>(null);
  const [match, setMatch] = useState<MatchData | null>(null);
  const [joinId, setJoinId] = useState("");
  const [secret, setSecret] = useState<number[]>([]);
  const [guess, setGuess] = useState<number[]>([]);
  const [history, setHistory] = useState<GuessRow[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [lastMatchId, setLastMatchId] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pendingGuess, setPendingGuess] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(() => localStorage.getItem("veilcode:turn-sound") !== "off");
  const audioContextRef = useRef<AudioContext | null>(null);
  const observedTurnRef = useRef<{ matchId: bigint; currentTurn: Address; status: number } | null>(null);

  const readyForNetwork = isConnected && chainId === sepolia.id;
  const isParticipant = Boolean(
    walletAddress && match && (walletAddress === match.playerA || walletAddress === match.playerB),
  );
  const isPlayerA = Boolean(walletAddress && match?.playerA === walletAddress);
  const myAttempts = match ? (isPlayerA ? match.attemptsA : match.attemptsB) : 0;
  const opponentAttempts = match ? (isPlayerA ? match.attemptsB : match.attemptsA) : 0;
  const isMyTurn = Boolean(walletAddress && match?.currentTurn === walletAddress);
  const missingContract = !contractAddress;

  useEffect(() => {
    if (!matchId || !match || !walletAddress) return;
    const previous = observedTurnRef.current;
    const turnStarted =
      previous?.matchId === matchId &&
      (previous.currentTurn !== match.currentTurn || (previous.status !== 1 && match.status === 1));
    if (
      previous &&
      turnStarted &&
      soundEnabled &&
      match.status === 1 &&
      match.currentTurn === walletAddress &&
      (previous.currentTurn !== walletAddress || previous.status !== 1)
    ) {
      const context = audioContextRef.current;
      if (context && context.state !== "closed") {
        void context
          .resume()
          .then(() => playTurnAlert(context))
          .catch((cause: unknown) => console.warn("Could not play the turn alert sound.", cause));
      }
    }
    observedTurnRef.current = { matchId, currentTurn: match.currentTurn, status: match.status };
  }, [matchId, match, walletAddress, soundEnabled]);

  useEffect(() => {
    if (!soundEnabled || typeof window.AudioContext === "undefined") return;
    const unlockAudio = () => {
      const context = audioContextRef.current ?? new window.AudioContext();
      audioContextRef.current = context;
      if (context.state === "suspended") void context.resume().catch(() => {});
    };
    window.addEventListener("pointerdown", unlockAudio, { once: true });
    window.addEventListener("keydown", unlockAudio, { once: true });
    return () => {
      window.removeEventListener("pointerdown", unlockAudio);
      window.removeEventListener("keydown", unlockAudio);
    };
  }, [soundEnabled]);

  const toggleTurnSound = () => {
    const enabled = !soundEnabled;
    setSoundEnabled(enabled);
    localStorage.setItem("veilcode:turn-sound", enabled ? "on" : "off");
    if (enabled && typeof window.AudioContext !== "undefined") {
      const context = audioContextRef.current ?? new window.AudioContext();
      audioContextRef.current = context;
      if (context.state === "suspended") void context.resume().catch(() => {});
    }
  };

  const refreshMatch = useCallback(
    async (id: bigint) => {
      if (!publicClient || !contractAddress) return;
      const result = await publicClient.readContract({
        address: contractAddress,
        abi: gameAbi,
        functionName: "getMatch",
        args: [id],
      });
      const [playerA, playerB, currentTurn, winner, createdAt, completedAt, attemptsA, attemptsB, status] = result;
      setMatch({
        playerA,
        playerB,
        currentTurn,
        winner,
        createdAt,
        completedAt,
        attemptsA,
        attemptsB,
        status,
      });
      const hasPendingGuess = await publicClient.readContract({
        address: contractAddress,
        abi: gameAbi,
        functionName: "hasPendingGuess",
        args: [id],
      });
      setPendingGuess(hasPendingGuess);
      setMatchId(id);
      setHistory(loadHistory(id, walletAddress));
      setLastMatchId(id.toString());
      localStorage.setItem("veilcode:last-match", id.toString());
    },
    [publicClient, walletAddress],
  );

  const refreshRooms = useCallback(async () => {
    if (!publicClient || !contractAddress) return;
    const nextId = await publicClient.readContract({
      address: contractAddress,
      abi: gameAbi,
      functionName: "nextMatchId",
    });
    const firstId = nextId > 26n ? nextId - 26n : 1n;
    const ids: bigint[] = [];
    for (let id = firstId; id < nextId; id += 1n) ids.push(id);
    const latest = await Promise.all(
      ids.map(async (id) => {
        const [creator, opponent, , , , , , , status] = await publicClient.readContract({
          address: contractAddress,
          abi: gameAbi,
          functionName: "getMatch",
          args: [id],
        });
        return status === 0 && opponent === ZERO_ADDRESS ? { id, creator } : null;
      }),
    );
    setRooms(latest.filter((room): room is Room => room !== null).reverse());
  }, [publicClient]);

  useEffect(() => {
    setLastMatchId(localStorage.getItem("veilcode:last-match") ?? "");
  }, []);

  useEffect(() => {
    if (!publicClient || !contractAddress) return;
    void refreshRooms().catch((cause: unknown) => {
      setError(cause instanceof Error ? cause.message : "Could not load open rooms.");
    });
    const timer = window.setInterval(() => {
      void refreshRooms().catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Could not refresh open rooms.");
      });
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [publicClient, refreshRooms]);

  useEffect(() => {
    if (!matchId || !publicClient || !contractAddress) return;
    const timer = window.setInterval(() => {
      void refreshMatch(matchId).catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Could not refresh this match.");
      });
    }, 8_000);
    return () => window.clearInterval(timer);
  }, [matchId, publicClient, refreshMatch]);

  const connectWallet = async () => {
    setError("");
    try {
      const connector = connectors[0];
      if (!connector) throw new Error("No injected wallet connector is available.");
      await connect({ connector });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Wallet connection failed.");
    }
  };

  const confirmTransaction = async (hash: Hex, label: string) => {
    if (!publicClient) throw new Error("Sepolia RPC client is not available.");
    setBusy(`${label} · waiting for confirmation`);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${label} transaction reverted.`);
    return receipt;
  };

  const startMatch = async () => {
    if (!contractAddress || !publicClient || !walletAddress) return;
    setError("");
    setNotice("");
    try {
      setBusy("Creating encrypted match");
      const hash = await writeContractAsync({
        address: contractAddress,
        abi: gameAbi,
        functionName: "createMatch",
      });
      const receipt = await confirmTransaction(hash, "Create match");
      const createdMatch = receipt.logs
        .filter((log) => log.address.toLowerCase() === contractAddress.toLowerCase())
        .map((log) => decodeEventLog({ abi: gameAbi, data: log.data, topics: log.topics, strict: false }))
        .find((event) => event.eventName === "MatchCreated");
      if (!createdMatch || createdMatch.eventName !== "MatchCreated") {
        throw new Error("The confirmed transaction did not emit a VEILCODE match ID.");
      }
      const id = createdMatch.args.matchId;
      if (typeof id !== "bigint") {
        throw new Error("The confirmed transaction emitted an invalid VEILCODE match ID.");
      }
      await refreshMatch(id);
      setNotice(`Match ${id} is open. Share its ID so an opponent can join.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create the match.");
    } finally {
      setBusy("");
    }
  };

  const joinMatch = async (id: bigint) => {
    if (!contractAddress || !walletAddress) return;
    setError("");
    setNotice("");
    try {
      setBusy("Joining match");
      const hash = await writeContractAsync({
        address: contractAddress,
        abi: gameAbi,
        functionName: "joinMatch",
        args: [id],
      });
      await confirmTransaction(hash, "Join match");
      await refreshMatch(id);
      setNotice("Match joined. Choose and encrypt your secret code.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not join this match.");
    } finally {
      setBusy("");
    }
  };

  const storeGuess = (row: GuessRow) => {
    if (!matchId || !walletAddress) return;
    const next = [...loadHistory(matchId, walletAddress), row];
    localStorage.setItem(getHistoryKey(matchId, walletAddress), JSON.stringify(next));
    setHistory(next);
  };

  const resumeLastMatch = async () => {
    if (!lastMatchId) return;
    try {
      await refreshMatch(BigInt(lastMatchId));
      setError("");
      setNotice("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not reopen the saved match.");
    }
  };

  const recoverPrivateFeedback = async () => {
    if (!contractAddress || !publicClient || !matchId || !walletAddress) return;
    setError("");
    try {
      const attempt = history.length;
      const [exactHandle, wrongHandle] = await publicClient.readContract({
        address: contractAddress,
        abi: gameAbi,
        functionName: "getFeedback",
        args: [matchId, walletAddress, attempt],
        account: walletAddress,
      });
      setBusy("Decrypting your private feedback");
      const feedback = await decryptFeedback(contractAddress, walletAddress, exactHandle, wrongHandle);
      const pendingKey = `veilcode:pending:${matchId}:${walletAddress.toLowerCase()}`;
      const saved = localStorage.getItem(pendingKey);
      const pendingCode: number[] = saved ? (JSON.parse(saved) as number[]) : [];
      storeGuess({ guess: pendingCode, attempt, ...feedback });
      localStorage.removeItem(pendingKey);
      setNotice("Private feedback decrypted for your wallet.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Private feedback could not be decrypted.");
    } finally {
      setBusy("");
    }
  };

  const validateSecret = async (id: bigint, player: Address) => {
    if (!publicClient || !contractAddress) return;
    setBusy("Checking your encrypted secret");
    const handle = await publicClient.readContract({
      address: contractAddress,
      abi: gameAbi,
      functionName: "getSecretValidation",
      args: [id, player],
    });
    const result = await decryptPublic([handle]);
    const valid = result.clearValues[handle];
    if (typeof valid !== "boolean") throw new Error("The Relayer returned an unexpected secret check result.");
    setBusy("Confirming secret validity onchain");
    const hash = await writeContractAsync({
      address: contractAddress,
      abi: gameAbi,
      functionName: "verifySecret",
      args: [id, player, result.abiEncodedClearValues, result.decryptionProof],
    });
    await confirmTransaction(hash, "Verify secret");
    await refreshMatch(id);
    setNotice(
      valid ? "Secret verified. Only its encrypted form is stored onchain." : "That encrypted code is invalid.",
    );
  };

  const submitSecret = async () => {
    if (!contractAddress || !walletAddress || !matchId || secret.length !== 4) return;
    setError("");
    setNotice("");
    try {
      setBusy("Encrypting your secret in this browser");
      const encrypted = await encryptCode(contractAddress, walletAddress, secret);
      setBusy("Submitting encrypted secret");
      const hash = await writeContractAsync({
        address: contractAddress,
        abi: gameAbi,
        functionName: "submitSecret",
        args: [matchId, encrypted.handles, encrypted.inputProof],
      });
      await confirmTransaction(hash, "Submit secret");
      setSecret([]);
      await validateSecret(matchId, walletAddress);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Secret submission did not complete.");
    } finally {
      setBusy("");
    }
  };

  const resolvePendingGuess = async () => {
    if (!contractAddress || !publicClient || !matchId || !walletAddress) return;
    setError("");
    try {
      setBusy("Checking encrypted guess and winner status");
      const [validityHandle, solvedHandle] = await publicClient.readContract({
        address: contractAddress,
        abi: gameAbi,
        functionName: "getPendingGuessValidation",
        args: [matchId],
        account: walletAddress,
      });
      const result = await decryptPublic([validityHandle, solvedHandle]);
      const valid = result.clearValues[validityHandle];
      const solved = result.clearValues[solvedHandle];
      if (typeof valid !== "boolean" || typeof solved !== "boolean") {
        throw new Error("The Relayer returned unexpected guess verification values.");
      }

      const nextAttempt = myAttempts;
      setBusy("Verifying guess result onchain");
      const hash = await writeContractAsync({
        address: contractAddress,
        abi: gameAbi,
        functionName: "verifyGuess",
        args: [matchId, result.abiEncodedClearValues, result.decryptionProof],
      });
      await confirmTransaction(hash, "Verify guess");

      if (!valid) {
        setNotice("Invalid code format. No attempt was used.");
      } else {
        const [exactHandle, wrongHandle] = await publicClient.readContract({
          address: contractAddress,
          abi: gameAbi,
          functionName: "getFeedback",
          args: [matchId, walletAddress, nextAttempt],
          account: walletAddress,
        });
        setBusy("Decrypting your private feedback");
        const feedback = await decryptFeedback(contractAddress, walletAddress, exactHandle, wrongHandle);
        const savedGuess =
          guess.length === 4
            ? guess
            : (JSON.parse(
                localStorage.getItem(`veilcode:pending:${matchId}:${walletAddress.toLowerCase()}`) ?? "[]",
              ) as number[]);
        const row = { guess: savedGuess, attempt: nextAttempt, ...feedback };
        storeGuess(row);
        localStorage.removeItem(`veilcode:pending:${matchId}:${walletAddress.toLowerCase()}`);
        setGuess([]);
        setNotice(solved ? "Code cracked. Match complete." : "Feedback decrypted privately for your wallet.");
      }
      await refreshMatch(matchId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Guess verification did not complete.");
    } finally {
      setBusy("");
    }
  };

  const submitGuess = async () => {
    if (!contractAddress || !walletAddress || !matchId || guess.length !== 4) return;
    setError("");
    setNotice("");
    try {
      setBusy("Encrypting your guess in this browser");
      const encrypted = await encryptCode(contractAddress, walletAddress, guess);
      setBusy("Submitting encrypted guess");
      const hash = await writeContractAsync({
        address: contractAddress,
        abi: gameAbi,
        functionName: "submitGuess",
        args: [matchId, encrypted.handles, encrypted.inputProof],
      });
      await confirmTransaction(hash, "Submit guess");
      localStorage.setItem(`veilcode:pending:${matchId}:${walletAddress.toLowerCase()}`, JSON.stringify(guess));
      await resolvePendingGuess();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Guess submission did not complete.");
    } finally {
      setBusy("");
    }
  };

  const continueSecretValidation = async () => {
    if (!matchId || !walletAddress) return;
    setError("");
    try {
      await validateSecret(matchId, walletAddress);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Secret validation did not complete.");
    } finally {
      setBusy("");
    }
  };

  const attemptList = useMemo(() => history.slice().sort((a, b) => a.attempt - b.attempt), [history]);
  const matchDuration =
    match?.completedAt && match.completedAt > 0n ? Math.max(0, Number(match.completedAt - match.createdAt)) : 0;

  return (
    <div className="app-shell min-h-screen">
      <header className="topbar">
        <button
          className="brand"
          onClick={() => {
            setMatchId(null);
            setMatch(null);
          }}
          aria-label="VEILCODE home"
        >
          <span className="brand-mark">
            <span />
          </span>
          <span className="brand-name">
            VEIL<span>CODE</span>
          </span>
        </button>
        <div className="topbar-right">
          <button
            className={`sound-toggle ${soundEnabled ? "" : "sound-toggle-muted"}`}
            onClick={toggleTurnSound}
            aria-label={soundEnabled ? "Mute turn alert sound" : "Enable turn alert sound"}
            title={soundEnabled ? "Mute turn alert sound" : "Enable turn alert sound"}
            aria-pressed={soundEnabled}
          >
            <span aria-hidden="true">{soundEnabled ? "♫" : "♪"}</span>
            <span className="sound-toggle-label">SOUND {soundEnabled ? "ON" : "OFF"}</span>
          </button>
          <span className="network-indicator">
            <i /> SEPOLIA · FHEVM
          </span>
          {isConnected ? (
            <button className="wallet-chip" onClick={() => disconnect()}>
              <span className="wallet-dot" />
              {shortAddress(walletAddress)}
              <span className="disconnect-label"> · disconnect</span>
            </button>
          ) : (
            <button
              className="button button-outline button-small"
              onClick={() => void connectWallet()}
              disabled={connecting}
            >
              {connecting ? "Connecting…" : "Connect wallet"}
            </button>
          )}
        </div>
      </header>

      {missingContract && (
        <div className="config-banner">
          <span>Deployment not configured</span>
          <p>
            Set <code>VITE_VEILCODE_ADDRESS</code> to a deployed Sepolia contract address to enable onchain play.
          </p>
        </div>
      )}
      {!missingContract && isConnected && chainId !== sepolia.id && (
        <div className="config-banner">
          <span>Switch network</span>
          <p>VEILCODE is configured for Ethereum Sepolia.</p>
          <button
            className="button button-small"
            onClick={() => switchChain({ chainId: sepolia.id })}
            disabled={switching}
          >
            {switching ? "Switching…" : "Switch to Sepolia"}
          </button>
        </div>
      )}

      {match && matchId !== null ? (
        <main className="match-page">
          <div className="page-kicker">
            <span className="pulse-dot" /> LIVE MATCH <span className="kicker-divider">/</span> #
            {matchId.toString().padStart(4, "0")}
          </div>
          {match.status === 2 ? (
            <section className="result-card panel">
              <div className="result-emblem">{match.winner === ZERO_ADDRESS ? "↔" : "✦"}</div>
              <p className="eyebrow">MATCH COMPLETE · PUBLICLY VERIFIED</p>
              <h1>
                {match.winner === ZERO_ADDRESS
                  ? "A perfect deadlock."
                  : match.winner === walletAddress
                    ? "Your mind prevailed."
                    : "A worthy opponent."}
              </h1>
              <p className="muted">
                {match.winner === ZERO_ADDRESS
                  ? "Both players used all ten attempts."
                  : `Winner ${shortAddress(match.winner)} cracked the encrypted code.`}
              </p>
              <div className="result-stats">
                <div>
                  <strong>{match.attemptsA + match.attemptsB}</strong>
                  <span>valid guesses</span>
                </div>
                <div>
                  <strong>
                    {Math.floor(matchDuration / 60)}:{String(matchDuration % 60).padStart(2, "0")}
                  </strong>
                  <span>match duration</span>
                </div>
                <div>
                  <strong className="verified">✓</strong>
                  <span>FHE verified</span>
                </div>
              </div>
              <button
                className="button button-primary"
                onClick={() => {
                  setMatch(null);
                  setMatchId(null);
                  setNotice("");
                }}
              >
                Return to lobby <span>↗</span>
              </button>
            </section>
          ) : (
            <>
              <div className="match-heading">
                <div>
                  <p className="eyebrow">CONFIDENTIAL DUEL</p>
                  <h1>{match.status === 0 ? "Set the code." : "Break the code."}</h1>
                  <p className="muted">
                    Four symbols. Six possibilities. Zero visibility into your opponent’s strategy.
                  </p>
                </div>
                <div className={`turn-pill ${isMyTurn ? "your-turn" : ""}`} aria-live="polite">
                  <span className="turn-pip" />
                  {match.status === 0 ? "WAITING ROOM" : isMyTurn ? "YOUR TURN" : "OPPONENT'S TURN"}
                </div>
              </div>

              <div className="match-layout">
                <aside className="match-sidebar panel">
                  <div className="panel-title">
                    <span>DUEL STATUS</span>
                    <span className="live-tag">{match.status === 0 ? "OPEN" : "ACTIVE"}</span>
                  </div>
                  <div className="room-code">
                    <span>ROOM ID</span>
                    <strong>#{matchId.toString().padStart(4, "0")}</strong>
                    <button onClick={() => void navigator.clipboard.writeText(matchId.toString())}>COPY ID</button>
                  </div>
                  <div className="player-row">
                    <div className="player-avatar cyan-avatar">A</div>
                    <div className="player-details">
                      <strong>{shortAddress(match.playerA)}</strong>
                      <span>CODE ARCHITECT</span>
                    </div>
                    <span className="player-score">
                      {match.attemptsA}
                      <small>/10</small>
                    </span>
                  </div>
                  <div className="player-row">
                    <div className="player-avatar violet-avatar">B</div>
                    <div className="player-details">
                      <strong>{match.playerB === ZERO_ADDRESS ? "Awaiting rival" : shortAddress(match.playerB)}</strong>
                      <span>{match.playerB === ZERO_ADDRESS ? "ROOM OPEN" : "CODEBREAKER"}</span>
                    </div>
                    <span className="player-score">
                      {match.attemptsB}
                      <small>/10</small>
                    </span>
                  </div>
                  <div className="side-divider" />
                  <div className="confidential-note">
                    <span className="lock-icon">⌑</span>
                    <div>
                      <strong>SHIELDED BY FHE</strong>
                      <p>Codes and guesses stay encrypted, even during evaluation.</p>
                    </div>
                  </div>
                  <div className="side-footer">
                    <span>POWERED BY ZAMA</span>
                    <span>● ONCHAIN</span>
                  </div>
                </aside>

                <section className="arena-main">
                  {match.status === 0 && match.playerB === ZERO_ADDRESS && (
                    <div className="waiting-panel panel">
                      <div className="waiting-radar">
                        <i />
                        <i />
                        <i />
                        <span>⌁</span>
                      </div>
                      <p className="eyebrow">ROOM #{matchId.toString().padStart(4, "0")} IS OPEN</p>
                      <h2>Waiting for a challenger</h2>
                      <p className="muted">
                        Share the match ID. Your secret stays private until both players are ready.
                      </p>
                      <button
                        className="button button-outline"
                        onClick={() => void navigator.clipboard.writeText(matchId.toString())}
                      >
                        Copy invite ID <span>↗</span>
                      </button>
                    </div>
                  )}

                  {match.status === 0 && match.playerB !== ZERO_ADDRESS && isParticipant && (
                    <SecretSetup
                      contractAddress={contractAddress}
                      walletAddress={walletAddress}
                      matchId={matchId}
                      secret={secret}
                      setSecret={setSecret}
                      busy={busy}
                      publicClient={publicClient}
                      onSubmit={submitSecret}
                      onContinue={continueSecretValidation}
                    />
                  )}

                  {match.status === 0 && match.playerB !== ZERO_ADDRESS && !isParticipant && (
                    <div className="waiting-panel panel">
                      <p className="eyebrow">PRIVATE MATCH</p>
                      <h2>You’re not in this duel.</h2>
                      <p className="muted">Only the two registered players can access the match.</p>
                    </div>
                  )}

                  {match.status === 1 && (
                    <BattlePanel
                      isParticipant={isParticipant}
                      isMyTurn={isMyTurn}
                      attempts={myAttempts}
                      opponentAttempts={opponentAttempts}
                      guess={guess}
                      setGuess={setGuess}
                      history={attemptList}
                      canRecover={myAttempts > attemptList.length}
                      busy={busy}
                      onSubmit={() => void submitGuess()}
                      onResolve={() => void resolvePendingGuess()}
                      onRecover={() => void recoverPrivateFeedback()}
                      pending={pendingGuess && isMyTurn}
                    />
                  )}
                </section>
              </div>
            </>
          )}
        </main>
      ) : (
        <main className="landing">
          <section className="hero-section">
            <div className="hero-copy">
              <div className="hero-kicker">
                <span className="pulse-dot" /> A CONFIDENTIAL MIND-BATTLE <span className="hero-line" />
              </div>
              <h1>
                Your mind is visible.
                <br />
                <span>Your secrets aren’t.</span>
              </h1>
              <p className="hero-lede">
                Challenge a rival to crack your four-symbol code. The chain computes every comparison—without ever
                seeing what you chose.
              </p>
              <div className="hero-actions">
                <button
                  className="button button-primary button-large"
                  onClick={() => void startMatch()}
                  disabled={!readyForNetwork || missingContract || writing || Boolean(busy)}
                >
                  Start a duel <span>↗</span>
                </button>
                {!isConnected && (
                  <button className="button button-quiet" onClick={() => void connectWallet()} disabled={connecting}>
                    Connect wallet
                  </button>
                )}
              </div>
              <div className="hero-proof">
                <span className="proof-lock">⌑</span> NO PLAINTEXT SECRETS <i /> ZAMA FHEVM <i /> SEPOLIA TESTNET
              </div>
            </div>
            <div className="hero-art" aria-label="Encrypted VEILCODE code visualization">
              <div className="art-orbit orbit-one" />
              <div className="art-orbit orbit-two" />
              <div className="art-scan scan-one" />
              <div className="art-scan scan-two" />
              <div className="art-core">
                <div className="core-grid" />
                <div className="core-lock">⌑</div>
                <span>ENCRYPTED</span>
              </div>
              <div className="floating-code code-top">
                <small>PLAYER A · SECRET</small>
                <div>
                  {SYMBOLS.slice(0, 4).map((symbol, i) => (
                    <b key={i}>{symbol}</b>
                  ))}
                </div>
                <span>FHE SEALED</span>
              </div>
              <div className="floating-code code-bottom">
                <small>PLAYER B · GUESS</small>
                <div>
                  {SYMBOLS.slice(2, 6).map((symbol, i) => (
                    <b key={i}>{symbol}</b>
                  ))}
                </div>
                <span>FHE SEALED</span>
              </div>
              <div className="orbit-label label-left">
                <i /> PRIVATE INPUT
              </div>
              <div className="orbit-label label-right">
                ONCHAIN LOGIC <i />
              </div>
              <span className="art-cross cross-a">+</span>
              <span className="art-cross cross-b">+</span>
            </div>
          </section>

          <section className="lobby-section" id="lobby">
            <div className="section-heading">
              <div>
                <p className="eyebrow">ENTER THE ARENA</p>
                <h2>One move ahead.</h2>
              </div>
              <div className="wallet-status">
                <span className={isConnected ? "connected-dot" : "disconnected-dot"} />
                {isConnected ? shortAddress(walletAddress) : "Wallet not connected"}
              </div>
            </div>
            {lastMatchId && (
              <button className="resume-match" onClick={() => void resumeLastMatch()}>
                <span>↗</span>
                <strong>Continue your last match</strong>
                <small>ROOM #{lastMatchId.padStart(4, "0")}</small>
              </button>
            )}
            <div className="lobby-grid">
              <div className="lobby-card panel create-card">
                <div className="card-icon cyan-icon">＋</div>
                <div className="card-copy">
                  <h3>Create a room</h3>
                  <p>Open a private duel. Share the room ID with your opponent.</p>
                </div>
                <button
                  className="button button-primary"
                  onClick={() => void startMatch()}
                  disabled={!readyForNetwork || missingContract || writing || Boolean(busy)}
                >
                  Create match <span>↗</span>
                </button>
              </div>
              <div className="lobby-card panel join-card">
                <div className="card-icon violet-icon">⌁</div>
                <div className="card-copy">
                  <h3>Join a room</h3>
                  <p>Have an invite? Enter the match ID to join the challenge.</p>
                </div>
                <form
                  className="join-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void joinMatch(BigInt(joinId));
                  }}
                >
                  <input
                    aria-label="Match ID"
                    inputMode="numeric"
                    placeholder="Enter match ID"
                    value={joinId}
                    onChange={(event) => setJoinId(event.target.value.replace(/\D/g, ""))}
                  />
                  <button
                    className="button button-outline"
                    type="submit"
                    disabled={!readyForNetwork || missingContract || !joinId || writing || Boolean(busy)}
                  >
                    Join <span>→</span>
                  </button>
                </form>
              </div>
            </div>

            <div className="rooms-heading">
              <div>
                <p className="eyebrow">OPEN CHALLENGES</p>
                <h3>Available rooms</h3>
              </div>
              <button className="refresh-link" onClick={() => void refreshRooms()}>
                ↻ Refresh
              </button>
            </div>
            {rooms.length > 0 ? (
              <div className="rooms-list">
                {rooms.map((room) => (
                  <div className="room-card panel" key={room.id.toString()}>
                    <div className="room-avatar">A</div>
                    <div className="room-meta">
                      <strong>
                        Open challenge <span>#{room.id.toString().padStart(4, "0")}</span>
                      </strong>
                      <small>HOSTED BY {shortAddress(room.creator).toUpperCase()}</small>
                    </div>
                    <span className="room-open">
                      <i /> OPEN
                    </span>
                    <button
                      className="button button-outline button-small"
                      onClick={() => void joinMatch(room.id)}
                      disabled={!readyForNetwork || room.creator === walletAddress || writing || Boolean(busy)}
                    >
                      {room.creator === walletAddress ? "Your room" : "Accept challenge"}
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <div className="empty-rooms panel">
                <span>⌁</span>
                <p>No open challenges just yet.</p>
                <small>Create a room or join with an invite ID.</small>
              </div>
            )}
          </section>

          <section className="how-section">
            <div className="how-intro">
              <p className="eyebrow">THE ADVANTAGE OF FHE</p>
              <h2>
                Play the game.
                <br />
                <span>Not the chain.</span>
              </h2>
            </div>
            <div className="how-steps">
              <div className="how-step">
                <span>01</span>
                <div className="step-icon">◇</div>
                <h3>Lock your code</h3>
                <p>Your four symbols are encrypted in your browser before the transaction is sent.</p>
              </div>
              <div className="step-connector" />
              <div className="how-step">
                <span>02</span>
                <div className="step-icon violet-step">⌁</div>
                <h3>Make your guess</h3>
                <p>The contract compares ciphertexts homomorphically. No reveal, no workaround.</p>
              </div>
              <div className="step-connector" />
              <div className="how-step">
                <span>03</span>
                <div className="step-icon">◉</div>
                <h3>Decrypt your clue</h3>
                <p>Only your wallet can decrypt exact and misplaced matches. The outcome is verifiable.</p>
              </div>
            </div>
          </section>

          <footer className="site-footer">
            <span className="brand-name">
              VEIL<span>CODE</span>
            </span>
            <span>INTELLIGENCE IS PUBLIC. STRATEGY IS NOT.</span>
            <span>BUILT WITH ZAMA FHEVM</span>
          </footer>
        </main>
      )}

      {(busy || writing) && (
        <div className="toast toast-progress">
          <span className="spinner" />
          {busy || "Confirm transaction in your wallet…"}
        </div>
      )}
      {error && (
        <div className="toast toast-error">
          <span>!</span>
          {error}
          <button onClick={() => setError("")}>×</button>
        </div>
      )}
      {notice && !error && !busy && (
        <div className="toast toast-success">
          <span>✓</span>
          {notice}
          <button onClick={() => setNotice("")}>×</button>
        </div>
      )}
    </div>
  );
}

function SecretSetup({
  contractAddress: configuredAddress,
  walletAddress,
  matchId,
  secret,
  setSecret,
  busy,
  publicClient,
  onSubmit,
  onContinue,
}: {
  contractAddress?: Address;
  walletAddress?: Address;
  matchId: bigint;
  secret: number[];
  setSecret: (value: number[] | ((previous: number[]) => number[])) => void;
  busy: string;
  publicClient?: ReturnType<typeof usePublicClient>;
  onSubmit: () => void;
  onContinue: () => void;
}) {
  const [submitted, setSubmitted] = useState(false);
  const [ready, setReady] = useState(false);
  const [loadingState, setLoadingState] = useState(false);

  useEffect(() => {
    if (!publicClient || !configuredAddress || !walletAddress) return;
    let active = true;
    const refresh = async () => {
      const [hasSubmitted, isReady] = await Promise.all([
        publicClient.readContract({
          address: configuredAddress,
          abi: gameAbi,
          functionName: "secretSubmitted",
          args: [matchId, walletAddress],
        }),
        publicClient.readContract({
          address: configuredAddress,
          abi: gameAbi,
          functionName: "secretReady",
          args: [matchId, walletAddress],
        }),
      ]);
      if (active) {
        setSubmitted(hasSubmitted);
        setReady(isReady);
      }
    };
    void refresh().catch((cause: unknown) => console.error("Could not read secret state.", cause));
    const timer = window.setInterval(() => {
      void refresh().catch((cause: unknown) => console.error("Could not refresh secret state.", cause));
    }, 8_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [configuredAddress, matchId, publicClient, walletAddress, busy]);

  const toggle = (symbol: number) => {
    setSecret((selected) =>
      selected.includes(symbol)
        ? selected.filter((item) => item !== symbol)
        : selected.length < 4
          ? [...selected, symbol]
          : selected,
    );
  };

  if (ready) {
    return (
      <div className="waiting-panel panel">
        <span className="verified-mark">✓</span>
        <p className="eyebrow">YOUR CODE IS SHIELDED</p>
        <h2>Secret locked in.</h2>
        <p className="muted">Waiting for the other player to encrypt and verify their code.</p>
      </div>
    );
  }
  if (submitted) {
    return (
      <div className="waiting-panel panel">
        <div className="waiting-radar">
          <i />
          <i />
          <i />
          <span>⌑</span>
        </div>
        <p className="eyebrow">PRIVATE VALIDATION PENDING</p>
        <h2>Secret submitted.</h2>
        <p className="muted">Resume the signed public check to verify your encrypted code.</p>
        <button
          className="button button-primary"
          onClick={() => {
            setLoadingState(true);
            onContinue();
            window.setTimeout(() => setLoadingState(false), 1200);
          }}
          disabled={Boolean(busy) || loadingState}
        >
          Continue verification <span>↗</span>
        </button>
      </div>
    );
  }
  return (
    <div className="secret-panel panel">
      <div className="panel-title">
        <span>YOUR SECRET CODE</span>
        <span className="step-count">STEP 01 / 02</span>
      </div>
      <div className="secret-instruction">
        <h2>Choose your four.</h2>
        <p>Your selection is encrypted before it reaches the chain. It cannot be changed after submission.</p>
      </div>
      <div className="code-slots">
        {Array.from({ length: 4 }, (_, index) => (
          <div className={`code-slot ${secret[index] !== undefined ? "slot-filled" : ""}`} key={index}>
            {secret[index] !== undefined ? (
              <>
                <b>{SYMBOLS[secret[index]]}</b>
                <small>0{index + 1}</small>
              </>
            ) : (
              <>
                <b>·</b>
                <small>0{index + 1}</small>
              </>
            )}
          </div>
        ))}
      </div>
      <div className="symbol-grid">
        {SYMBOLS.map((symbol, index) => (
          <button
            className={`symbol-button ${secret.includes(index) ? "symbol-selected" : ""}`}
            key={symbol}
            onClick={() => toggle(index)}
            aria-label={`Select symbol ${index + 1}`}
            disabled={Boolean(busy)}
          >
            <span>{symbol}</span>
            <small>0{index + 1}</small>
          </button>
        ))}
      </div>
      <div className="encrypt-explainer">
        <span className="lock-icon">⌑</span>
        <p>
          <strong>Private by design</strong>Your code is encrypted client-side. Only match feedback can be decrypted by
          you.
        </p>
      </div>
      <button
        className="button button-primary full-button"
        onClick={onSubmit}
        disabled={secret.length !== 4 || Boolean(busy)}
      >
        Encrypt &amp; lock code <span>↗</span>
      </button>
      <p className="small-note">You’ll confirm one wallet transaction. Your code itself is never sent as plaintext.</p>
    </div>
  );
}

function BattlePanel({
  isParticipant,
  isMyTurn,
  attempts,
  opponentAttempts,
  guess,
  setGuess,
  history,
  canRecover,
  busy,
  onSubmit,
  onResolve,
  onRecover,
  pending,
}: {
  isParticipant: boolean;
  isMyTurn: boolean;
  attempts: number;
  opponentAttempts: number;
  guess: number[];
  setGuess: (value: number[] | ((previous: number[]) => number[])) => void;
  history: GuessRow[];
  canRecover: boolean;
  busy: string;
  onSubmit: () => void;
  onResolve: () => void;
  onRecover: () => void;
  pending: boolean;
}) {
  const [pendingCheck, setPendingCheck] = useState(false);
  const remaining = Math.max(0, 10 - attempts);
  const toggle = (symbol: number) => {
    setGuess((selected) =>
      selected.includes(symbol)
        ? selected.filter((item) => item !== symbol)
        : selected.length < 4
          ? [...selected, symbol]
          : selected,
    );
  };

  useEffect(() => {
    setPendingCheck(pending);
  }, [pending]);

  return (
    <div className="battle-layout">
      <section className="battle-board panel">
        <div className="panel-title">
          <span>YOUR DECRYPTED INTEL</span>
          <span className="attempt-tag">{remaining} ATTEMPTS LEFT</span>
        </div>
        {!isParticipant ? (
          <div className="empty-history">
            <span>⌑</span>
            <p>This arena is private to its two players.</p>
          </div>
        ) : history.length === 0 ? (
          <div className="empty-history">
            <span>⌁</span>
            <p>No clues yet. Your first guess begins the battle.</p>
            <small>Private feedback will appear here after the FHE computation.</small>
          </div>
        ) : (
          <div className="guess-history">
            {history.map((row) => (
              <div className="history-row" key={row.attempt}>
                <span className="history-index">{String(row.attempt + 1).padStart(2, "0")}</span>
                <div className="history-code">
                  {row.guess.map((symbol, index) => (
                    <b key={`${row.attempt}-${index}`}>{SYMBOLS[symbol]}</b>
                  ))}
                </div>
                <div className="feedback-chip">
                  <i className="exact-dot" />
                  <strong>{row.exact ?? "—"}</strong>
                  <span>EXACT</span>
                </div>
                <div className="feedback-chip">
                  <i className="wrong-dot" />
                  <strong>{row.wrong ?? "—"}</strong>
                  <span>MISPLACED</span>
                </div>
              </div>
            ))}
          </div>
        )}
        {isParticipant && canRecover && !pendingCheck && (
          <button className="recover-link" onClick={onRecover} disabled={Boolean(busy)}>
            Decrypt recent private feedback <span>↗</span>
          </button>
        )}
        <div className="history-footer">
          <span>OPPONENT’S ATTEMPTS</span>
          <div>
            {Array.from({ length: 10 }, (_, i) => (
              <i className={i < opponentAttempts ? "attempt-used" : ""} key={i} />
            ))}
          </div>
          <strong>{opponentAttempts}/10</strong>
        </div>
      </section>

      <section className="guess-panel panel">
        <div className="panel-title">
          <span>SUBMIT A GUESS</span>
          <span className={`turn-mini ${isMyTurn ? "turn-mini-active" : ""}`}>
            <i />
            {isMyTurn ? "YOUR MOVE" : "WAITING"}
          </span>
        </div>
        <div className="guess-instruction">
          <h2>Read the pattern.</h2>
          <p>Match the hidden sequence. Feedback is encrypted for everyone except you.</p>
        </div>
        <div className="code-slots guess-slots">
          {Array.from({ length: 4 }, (_, index) => (
            <div className={`code-slot ${guess[index] !== undefined ? "slot-filled" : ""}`} key={index}>
              {guess[index] !== undefined ? (
                <>
                  <b>{SYMBOLS[guess[index]]}</b>
                  <small>0{index + 1}</small>
                </>
              ) : (
                <>
                  <b>·</b>
                  <small>0{index + 1}</small>
                </>
              )}
            </div>
          ))}
        </div>
        <div className="symbol-grid guess-symbol-grid">
          {SYMBOLS.map((symbol, index) => (
            <button
              className={`symbol-button ${guess.includes(index) ? "symbol-selected" : ""}`}
              key={symbol}
              onClick={() => toggle(index)}
              aria-label={`Guess symbol ${index + 1}`}
              disabled={!isMyTurn || Boolean(busy) || !isParticipant}
            >
              <span>{symbol}</span>
              <small>0{index + 1}</small>
            </button>
          ))}
        </div>
        {pendingCheck ? (
          <button className="button button-primary full-button" onClick={onResolve} disabled={Boolean(busy)}>
            Resolve encrypted result <span>↗</span>
          </button>
        ) : (
          <button
            className="button button-primary full-button"
            onClick={onSubmit}
            disabled={!isMyTurn || guess.length !== 4 || remaining === 0 || Boolean(busy) || !isParticipant}
          >
            Encrypt &amp; submit guess <span>↗</span>
          </button>
        )}
        <p className="small-note">
          <span className="lock-icon">⌑</span> Your guess is encrypted in this browser before submission.
        </p>
      </section>
    </div>
  );
}
