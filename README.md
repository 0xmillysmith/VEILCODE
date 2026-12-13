# VEILCODE

**Your mind is visible. Your secrets aren't.**

VEILCODE is a two-player, no-wager code-breaking game built around Zama FHEVM. Both players commit a four-symbol code
chosen from six symbols, then take alternating turns guessing the opponent's code. The contract evaluates ciphertexts
homomorphically; only a player's own exact/misplaced feedback is user-decryptable. A signed public-decryption proof
verifies the solved bit before a winner is recorded.

> **Prototype status:** the contract and frontend are implemented and the encrypted game flow is tested against the
> repository's FHEVM Hardhat mock. This checkout has not been deployed to Sepolia and has no live demo or contract
> address. Do not treat local mock tests as proof of a live network deployment.

## Gameplay

1. Connect an injected wallet on Sepolia.
2. Create a room and share its match ID, or join an open room / enter an invite ID.
3. Each player selects four unique symbols. The browser encrypts them before the secret transaction is sent.
4. Players alternate encrypted guesses. A public validity check enforces four unique symbols in range.
5. After verification, the guesser signs a user-decryption request and sees their private exact/misplaced counts.
6. Only a publicly verified solved result ends the match. Each player has at most ten valid guesses; a match with no
   winner ends in a draw.

An optional turn chime plays when an active match becomes your turn. Use the sound control in the top bar to mute or
re-enable it; the preference is saved in this browser.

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
  GuessingPlayer -->|User-decrypt signature| Relayer[Zama Relayer]
  Relayer -->|Exact + misplaced feedback| GuessingPlayer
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
  `FHE.add` calculate exact and total matches; `FHE.sub` derives misplaced matches.
- **Feedback:** output handles are granted to the contract and the guessing player only. No plaintext feedback is
  emitted in a game event. The Relayer user-decryption flow requires a wallet signature and the matching FHE ACL
  permissions.
- **Winner:** the contract makes only the encrypted solved boolean publicly decryptable. `verifyGuess` calls
  `FHE.checkSignatures` against the handles and ABI-encoded clear results before recording the winner. Secret handles
  are never publicly decrypted.
- **Turn safety:** match participants, turn ownership, pending public verification, one immutable secret per player, ten
  valid guesses per player, and completed-match immutability are enforced by the contract.

### Game state and client

- `contracts/VEILCODE.sol` — match lifecycle, encrypted code/guess validation, FHE comparison, ACLs, private feedback,
  and signed public winner verification.
- `test/VEILCODE.ts` — local FHEVM mock tests covering encrypted code checks, private feedback, comparison counts,
  turns, invalid inputs, winner verification, and the ten-guess draw.
- `frontend/src/App.tsx` — responsive lobby, open-room listing, secret selection, battle arena, private feedback
  history, and results.
- `frontend/src/fhe.ts` — pinned Relayer SDK browser integration for Sepolia encryption, user decryption, and signed
  public decryption.
- `frontend/src/abi.ts` — typed client ABI for the game contract.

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

**Live demo:** not deployed yet. **Sepolia contract:** `0xd5389b924d6Be500a407Dcd3e097B2959922Fbc8`

## Known limitations

- The initial deployed contract address is `0xd5389b924d6Be500a407Dcd3e097B2959922Fbc8`, but source verification and
  live end-to-end FHE gameplay are not yet confirmed. A hosted demo is not included.
- The project is a testnet prototype, not an audited production game. FHE operations and Relayer responses can take time
  and may require retries.
- The secret-validity boolean is public so the contract can enforce legal codes; it reveals neither symbol values nor
  ordering.
- The browser stores a player's own visible guesses and decrypted feedback locally for history. The contract does not
  publish guesses or offer cross-device guess-history recovery.
- The lobby scans only the most recent 26 sequential match IDs for open rooms; older rooms can still be joined by ID.
- A player who submits a malformed encrypted code forfeits the match. There is no timeout, cancellation, ranking, or
  rematch automation.
- The frontend expects an injected wallet. Wallet connection and Relayer signing must be tested with the intended wallet
  and current Zama Sepolia services.
