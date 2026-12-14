# VEILCODE

**Your mind is visible. Your secrets aren't.**

VEILCODE is a two-player, no-wager code-breaking game built around Zama FHEVM. Both players commit a four-symbol code
chosen from six symbols, then take alternating turns guessing the opponent's code. The contract evaluates ciphertexts
homomorphically; only a player's own exact/misplaced/wrong feedback is user-decryptable. A signed public-decryption
proof verifies the solved bit before a winner is recorded. Private feedback now reports exact, misplaced, and wrong
symbols.

> **Prototype status:** the upgraded contract is deployed to Sepolia and the encrypted game flow is tested against the
> repository's FHEVM Hardhat mock. A live two-wallet match has also completed on Sepolia as a draw after both players
> used five valid guesses. Private feedback values remain wallet-only and cannot be inspected from public chain state.

## Gameplay

1. Connect an injected wallet on Sepolia.
2. Create a room and share its match ID, or join an open room / enter an invite ID.
3. Each player selects four unique symbols. The browser encrypts them before the secret transaction is sent.
4. Players alternate encrypted guesses. A public validity check enforces four unique symbols in range.
5. After verification, the guesser authorizes private decryption and sees their EXACT, MISPLACED, and WRONG counts.
6. Only a publicly verified solved result ends the match. Each player has at most five valid guesses; a match with no
   winner after both players use their five attempts ends in a draw.

Every guess still requires an encrypted-guess transaction and a verification transaction: public decryption happens
through the Relayer, and the contract must verify its proof onchain before it advances the turn. Private user-decryption
does not submit a transaction. The first request (and requests after its one-day authorization expires) require an
EIP-712 wallet signature; the authorized keypair and signature are reused in memory between then and expiry.

Turn changes show a temporary in-game notification and play an optional sound. The top bar has independent ambient-music
and sound-effect controls, plus a music-volume slider. Original synthesized ambience starts only after interaction,
pauses while the tab is hidden, and the independent preferences are saved in this browser.

Invalid encrypted codes are permanently rejected and forfeit to the opponent; submitted codes cannot be replaced. No
token, wager, or payment mechanism is included.

## Architecture

```mermaid
flowchart LR
  PlayerA[Player A browser] -->|Encrypt code with Relayer SDK| TxA[Sepolia transaction]
  PlayerB[Player B browser] -->|Encrypt code with Relayer SDK| TxB[Sepolia transaction]
  TxA --> Game[VEILCODE.sol]
  TxB --> Game
  PlayerA -->|Encrypt guess + proof| Game
  Game -->|FHE eq / add / sub| Cipher[Encrypted feedback handles]
  Cipher -->|FHE ACL: guesser only| GuessingPlayer[Guessing player's wallet]
  GuessingPlayer -->|User-decrypt authorization| Relayer[Zama Relayer]
  Relayer -->|Exact + misplaced + wrong| GuessingPlayer
  Game -->|Solved ebool handle| PublicCheck[Public decryption]
  PublicCheck -->|KMS proof + solved bit| Game
  Game -->|Winner / draw| MatchResult[Public match result]
```

### Confidentiality model

- **Secrets and guesses:** `externalEuint8[4]` input handles with Relayer-generated proofs. The contract stores
  encrypted secret values; guesses are evaluated without storing or emitting plaintext.
- **Validity:** encrypted range and uniqueness checks produce a public-decryptable boolean. Only validity is revealed;
  this lets the contract reject malformed codes without trusting client-side validation.
- **Comparison:** position equality and the 4×4 symbol comparisons use `FHE.eq`; encrypted boolean-to-integer casts and
  `FHE.add` calculate exact and total matches; `FHE.sub` derives misplaced matches and wrong-symbol counts.
- **Feedback:** output handles are granted to the contract and the guessing player only. No plaintext feedback is
  emitted in a game event. The Relayer user-decryption flow requires a wallet signature and the matching FHE ACL
  permissions. Its keypair and EIP-712 authorization are reused in memory for the active account, network, and contract
  while the one-day authorization remains valid; changing any of these clears the cache.
- **Winner:** the contract makes only the encrypted solved boolean publicly decryptable. `verifyGuess` calls
  `FHE.checkSignatures` against the handles and ABI-encoded clear results before recording the winner. Secret handles
  are never publicly decrypted.
- **Turn safety:** match participants, turn ownership, pending public verification, one immutable secret per player,
  five valid guesses per player, and completed-match immutability are enforced by the contract.
- **Wrong-symbol bound:** with both codes containing four unique symbols selected from six, at least two symbols
  overlap. Therefore a legal guess can contain at most two WRONG symbols.

### Game state and client

- `contracts/VEILCODE.sol` — match lifecycle, encrypted code/guess validation, FHE comparison, ACLs, private feedback,
  and signed public winner verification.
- `test/VEILCODE.ts` — local FHEVM mock tests covering encrypted code checks, private three-value feedback, comparison
  counts, permissions, turns, invalid inputs, winner verification, five guesses per player, and the draw.
- `frontend/src/App.tsx` — responsive lobby, open-room listing, secret selection, battle arena, private feedback
  history, and results.
- `frontend/src/fhe.ts` — pinned Relayer SDK browser integration for Sepolia encryption, user decryption, and signed
  public decryption.
- `frontend/src/abi.ts` — typed client ABI for the game contract.
- `frontend/src/audio.ts` — original synthesized ambient music and game sound effects using a reusable Web Audio
  context.

## Requirements

- Node.js 20+
- npm
- An injected browser wallet configured for Ethereum Sepolia
- Sepolia ETH for gas
- A Sepolia RPC endpoint and funded deployment wallet for deployment

The versions of `@fhevm/solidity`, `@fhevm/hardhat-plugin`, and `@zama-fhe/relayer-sdk` are pinned through
`package-lock.json`; their APIs were checked against the installed package versions.

## Install and test

```bash
npm ci
npm run compile
npm test
npm run build:ts
npm run build:web
```

The game tests use Zama's FHEVM Hardhat mock integration. They do not substitute plaintext Solidity comparisons.
`test/FHECounterSepolia.ts` is an optional template smoke test and requires an actual Sepolia deployment.

Run the frontend after deploying:

```bash
Copy-Item frontend/.env.example frontend/.env.local
# Set VITE_VEILCODE_ADDRESS in frontend/.env.local to the deployment output.
npm run dev
```

Vite runs at its normal local development URL. `npm run build:web` type-checks and builds the standalone frontend in
`frontend/dist`.

## Sepolia deployment

Set Hardhat's encrypted variables; do not put a mnemonic in a committed file:

```bash
npx hardhat vars set MNEMONIC
# Optional: replace the default public Sepolia RPC endpoint.
npx hardhat vars set SEPOLIA_RPC_URL
npx hardhat vars set ETHERSCAN_API_KEY
npm run compile
npm run deploy:sepolia
```

`MNEMONIC` is required for deployment. `SEPOLIA_RPC_URL` is optional and defaults to a public Sepolia RPC endpoint. The
script deploys `VEILCODE` and prints the actual address. Copy that address into `frontend/.env.local` as
`VITE_VEILCODE_ADDRESS`, then rebuild/restart the frontend. The frontend uses the official `SepoliaConfig` exported by
the installed Relayer SDK; no relayer or contract addresses are fabricated in this repository.

Optional source verification:

```bash
npx hardhat verify --network sepolia <DEPLOYED_VEILCODE_ADDRESS>
```

## Demo

**Live demo:** [VEILCODE on Vercel](https://veilcode-six.vercel.app/). **Current Sepolia contract:**
`0x1e676E45C38dCE57ea1a7593fb731FE08847B199`. **Previous contract:** `0xd5389b924d6Be500a407Dcd3e097B2959922Fbc8` (old
ten-attempt, two-feedback ABI; incompatible).

For Vercel, use the repository root as the project root, `npm run build:web` as the build command, and `frontend/dist`
as the output directory. Set `VITE_VEILCODE_ADDRESS` to `0x1e676E45C38dCE57ea1a7593fb731FE08847B199` for Preview and
Production, then redeploy the frontend. The contract address is public configuration, not a secret.

## Known limitations

- The previous contract address is incompatible with this upgraded ABI. Sourcify confirms matching creation and runtime
  bytecode for the new contract. A live two-wallet draw is confirmed onchain, but private feedback rendering can only be
  confirmed by the players in their own browsers.
- The project is a testnet prototype, not an audited production game. FHE operations and Relayer responses can take time
  and may require retries.
- The secret-validity boolean is public so the contract can enforce legal codes; it reveals neither symbol values nor
  ordering.
- The browser stores a player's own visible guesses and decrypted feedback locally for history. The contract does not
  publish guesses or offer cross-device guess-history recovery.
- Completed-duel records are kept in the current wallet's browser storage and only include matches this browser has
  observed completing.
- The browser's cached decryption keypair is memory-only and is cleared when account, network, or contract changes.
- The lobby scans only the most recent 26 sequential match IDs for open rooms; older rooms can still be joined by ID.
- A player who submits a malformed encrypted code forfeits the match. There is no timeout, cancellation, ranking, or
  rematch automation.
- The frontend expects an injected wallet. Wallet connection and Relayer signing must be tested with the intended wallet
  and current Zama Sepolia services.
