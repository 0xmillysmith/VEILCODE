import { parseAbi } from "viem";

export const gameAbi = parseAbi([
  "function CODE_LENGTH() view returns (uint8)",
  "function MAX_GUESSES() view returns (uint8)",
  "function nextMatchId() view returns (uint256)",
  "function secretSubmitted(uint256 matchId, address player) view returns (bool)",
  "function secretReady(uint256 matchId, address player) view returns (bool)",
  "function createMatch() returns (uint256 matchId)",
  "function joinMatch(uint256 matchId)",
  "function submitSecret(uint256 matchId, bytes32[4] encryptedCode, bytes inputProof)",
  "function verifySecret(uint256 matchId, address player, bytes abiEncodedCleartexts, bytes proof)",
  "function submitGuess(uint256 matchId, bytes32[4] encryptedGuess, bytes inputProof)",
  "function verifyGuess(uint256 matchId, bytes abiEncodedCleartexts, bytes proof)",
  "function getMatch(uint256 matchId) view returns (address playerA, address playerB, address currentTurn, address winner, uint64 createdAt, uint64 completedAt, uint8 attemptsA, uint8 attemptsB, uint8 status)",
  "function getSecretValidation(uint256 matchId, address player) view returns (bytes32)",
  "function getPendingGuessValidation(uint256 matchId) view returns (bytes32 validity, bytes32 solved)",
  "function hasPendingGuess(uint256 matchId) view returns (bool pending)",
  "function getFeedback(uint256 matchId, address player, uint8 attempt) view returns (bytes32 exact, bytes32 misplaced, bytes32 wrong)",
  "event MatchCreated(uint256 indexed matchId, address indexed creator)",
]);
