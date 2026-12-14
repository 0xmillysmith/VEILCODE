// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title VEILCODE confidential code-breaking game
/// @author VEILCODE
/// @notice Runs a two-player code-breaking match with encrypted codes and private feedback.
contract VEILCODE is ZamaEthereumConfig {
    /// @notice Number of symbols in each code.
    uint8 public constant CODE_LENGTH = 4;
    /// @notice Number of selectable symbols.
    uint8 public constant SYMBOL_COUNT = 6;
    /// @notice Maximum valid guesses per player.
    uint8 public constant MAX_GUESSES = 5;

    enum MatchStatus {
        Open,
        Active,
        Complete
    }

    struct MatchData {
        address playerA;
        address playerB;
        address currentTurn;
        address winner;
        uint64 createdAt;
        uint64 completedAt;
        uint8 attemptsA;
        uint8 attemptsB;
        MatchStatus status;
        bool pendingGuess;
        euint8[4] secretA;
        euint8[4] secretB;
        ebool pendingSecretAValidation;
        ebool pendingSecretBValidation;
        ebool pendingGuessValidity;
        ebool pendingGuessSolved;
        euint8 pendingExact;
        euint8 pendingMisplaced;
        euint8 pendingWrong;
    }

    /// @notice Identifier assigned to the next created match.
    uint256 public nextMatchId = 1;
    mapping(uint256 matchId => MatchData game) private _matches;
    /// @notice Whether a player has permanently submitted a secret for a match.
    mapping(uint256 matchId => mapping(address player => bool submitted)) public secretSubmitted;
    /// @notice Whether the public validation result for a player's secret was processed.
    mapping(uint256 matchId => mapping(address player => bool verified)) public secretValidationComplete;
    /// @notice Whether a player's encrypted secret passed the public validity check.
    mapping(uint256 matchId => mapping(address player => bool ready)) public secretReady;
    mapping(uint256 matchId => mapping(address player => mapping(uint8 attempt => euint8 value)))
        private _exactFeedback;
    mapping(uint256 matchId => mapping(address player => mapping(uint8 attempt => euint8 value)))
        private _misplacedFeedback;
    mapping(uint256 matchId => mapping(address player => mapping(uint8 attempt => euint8 value)))
        private _wrongFeedback;

    /// @notice Emitted when a player creates a match.
    /// @param matchId The new match identifier.
    /// @param creator The player who created the match.
    event MatchCreated(uint256 indexed matchId, address indexed creator);
    /// @notice Emitted when an opponent joins.
    /// @param matchId The match identifier.
    /// @param opponent The player who joined.
    event MatchJoined(uint256 indexed matchId, address indexed opponent);
    /// @notice Emitted when a player submits an encrypted secret.
    /// @param matchId The match identifier.
    /// @param player The player who submitted the secret.
    event SecretSubmitted(uint256 indexed matchId, address indexed player);
    /// @notice Emitted when public decryption verifies a secret's validity.
    /// @param matchId The match identifier.
    /// @param player The player whose secret was checked.
    /// @param valid Whether the code contains four unique in-range symbols.
    event SecretVerified(uint256 indexed matchId, address indexed player, bool indexed valid);
    /// @notice Emitted when both secrets are verified and play begins.
    /// @param matchId The match identifier.
    /// @param firstTurn The first player to guess.
    event MatchStarted(uint256 indexed matchId, address indexed firstTurn);
    /// @notice Emitted when a valid guess is resolved.
    /// @param matchId The match identifier.
    /// @param player The player who guessed.
    event GuessResolved(uint256 indexed matchId, address indexed player);
    /// @notice Emitted when a match ends.
    /// @param matchId The match identifier.
    /// @param winner The winning player, or the zero address for a draw.
    /// @param draw Whether the match ended in a draw.
    event MatchCompleted(uint256 indexed matchId, address indexed winner, bool indexed draw);

    error InvalidMatch();
    error NotParticipant();
    error InvalidMatchState();
    error InvalidTurn();
    error SecretAlreadySubmitted();
    error SecretNotReady();
    error GuessAlreadyPending();
    error GuessLimitReached();
    error InvalidDecryptionResult();

    /// @notice Creates a new match and registers the caller as player A.
    /// @return matchId The newly assigned match identifier.
    function createMatch() external returns (uint256 matchId) {
        matchId = nextMatchId;
        ++nextMatchId;
        MatchData storage game = _matches[matchId];
        game.playerA = msg.sender;
        game.createdAt = uint64(block.timestamp);
        game.status = MatchStatus.Open;
        emit MatchCreated(matchId, msg.sender);
    }

    /// @notice Joins an open match as player B.
    /// @param matchId The match identifier to join.
    function joinMatch(uint256 matchId) external {
        MatchData storage game = _getMatch(matchId);
        if (game.status != MatchStatus.Open || game.playerA == msg.sender || game.playerB != address(0)) {
            revert InvalidMatchState();
        }

        game.playerB = msg.sender;
        emit MatchJoined(matchId, msg.sender);
    }

    /// @notice Submits and privately validates a player's encrypted four-symbol code.
    /// @param matchId The match identifier.
    /// @param encryptedCode The four encrypted symbols.
    /// @param inputProof The proof accompanying the encrypted inputs.
    function submitSecret(
        uint256 matchId,
        externalEuint8[4] calldata encryptedCode,
        bytes calldata inputProof
    ) external {
        MatchData storage game = _getMatch(matchId);
        _requireParticipant(game, msg.sender);
        if (game.status != MatchStatus.Open) revert InvalidMatchState();
        if (secretSubmitted[matchId][msg.sender]) revert SecretAlreadySubmitted();
        if (game.playerB == address(0)) revert InvalidMatchState();

        euint8[4] memory secret;
        ebool valid = FHE.asEbool(true);
        for (uint8 i = 0; i < CODE_LENGTH; ++i) {
            secret[i] = FHE.fromExternal(encryptedCode[i], inputProof);
            FHE.allowThis(secret[i]);
            valid = FHE.and(valid, FHE.lt(secret[i], SYMBOL_COUNT));
            for (uint8 j = 0; j < i; ++j) {
                valid = FHE.and(valid, FHE.ne(secret[i], secret[j]));
            }
        }

        _storeSecret(game, msg.sender, secret);
        secretSubmitted[matchId][msg.sender] = true;
        valid = FHE.makePubliclyDecryptable(valid);
        if (msg.sender == game.playerA) {
            game.pendingSecretAValidation = valid;
        } else {
            game.pendingSecretBValidation = valid;
        }
        emit SecretSubmitted(matchId, msg.sender);
    }

    /// @notice Verifies the FHE public-decryption proof for a submitted secret's validity bit.
    /// @param matchId The match identifier.
    /// @param player The player whose validation result is being verified.
    /// @param abiEncodedCleartexts The ABI-encoded decrypted validity boolean.
    /// @param proof The KMS decryption proof.
    function verifySecret(
        uint256 matchId,
        address player,
        bytes calldata abiEncodedCleartexts,
        bytes calldata proof
    ) external {
        MatchData storage game = _getMatch(matchId);
        _requireParticipant(game, player);
        if (!secretSubmitted[matchId][player] || secretValidationComplete[matchId][player]) {
            revert InvalidMatchState();
        }

        ebool validation = _secretValidation(game, player);
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = ebool.unwrap(validation);
        FHE.checkSignatures(handles, abiEncodedCleartexts, proof);

        bool valid = abi.decode(abiEncodedCleartexts, (bool));
        secretValidationComplete[matchId][player] = true;
        secretReady[matchId][player] = valid;
        emit SecretVerified(matchId, player, valid);

        if (!valid) {
            game.winner = _opponent(game, player);
            _complete(game, matchId, game.winner);
            return;
        }

        if (secretReady[matchId][game.playerA] && secretReady[matchId][game.playerB]) {
            game.status = MatchStatus.Active;
            game.currentTurn = game.playerA;
            emit MatchStarted(matchId, game.playerA);
        }
    }

    /// @notice Submits an encrypted guess and calculates encrypted feedback.
    /// @param matchId The match identifier.
    /// @param encryptedGuess The four encrypted guess symbols.
    /// @param inputProof The proof accompanying the encrypted inputs.
    function submitGuess(
        uint256 matchId,
        externalEuint8[4] calldata encryptedGuess,
        bytes calldata inputProof
    ) external {
        MatchData storage game = _getMatch(matchId);
        if (game.status != MatchStatus.Active) revert InvalidMatchState();
        if (game.currentTurn != msg.sender) revert InvalidTurn();
        if (game.pendingGuess) revert GuessAlreadyPending();
        if (_attempts(game, msg.sender) == MAX_GUESSES) revert GuessLimitReached();

        address opponent = _opponent(game, msg.sender);
        if (!secretReady[matchId][opponent]) revert SecretNotReady();

        (ebool valid, euint8 exact, euint8 misplaced, euint8 wrong) = _computeFeedback(
            game,
            opponent,
            encryptedGuess,
            inputProof
        );
        game.pendingGuessValidity = FHE.makePubliclyDecryptable(valid);
        game.pendingGuessSolved = FHE.makePubliclyDecryptable(FHE.eq(exact, CODE_LENGTH));
        game.pendingExact = FHE.allowThis(exact);
        game.pendingMisplaced = FHE.allowThis(misplaced);
        game.pendingWrong = FHE.allowThis(wrong);
        game.pendingGuess = true;
    }

    /// @notice Verifies public validity and solved bits, then releases feedback to the guesser.
    /// @param matchId The match identifier.
    /// @param abiEncodedCleartexts The ABI-encoded validity and solved booleans.
    /// @param proof The KMS decryption proof.
    function verifyGuess(uint256 matchId, bytes calldata abiEncodedCleartexts, bytes calldata proof) external {
        MatchData storage game = _getMatch(matchId);
        if (game.status != MatchStatus.Active || !game.pendingGuess) revert InvalidMatchState();

        bytes32[] memory handles = new bytes32[](2);
        handles[0] = ebool.unwrap(game.pendingGuessValidity);
        handles[1] = ebool.unwrap(game.pendingGuessSolved);
        FHE.checkSignatures(handles, abiEncodedCleartexts, proof);

        (bool valid, bool solved) = abi.decode(abiEncodedCleartexts, (bool, bool));
        address guesser = game.currentTurn;
        if (valid) {
            uint8 attempt = _attempts(game, guesser);
            _exactFeedback[matchId][guesser][attempt] = FHE.allow(game.pendingExact, guesser);
            _misplacedFeedback[matchId][guesser][attempt] = FHE.allow(game.pendingMisplaced, guesser);
            _wrongFeedback[matchId][guesser][attempt] = FHE.allow(game.pendingWrong, guesser);
            _setAttempts(game, guesser, attempt + 1);
            emit GuessResolved(matchId, guesser);

            if (solved) {
                game.winner = guesser;
                _complete(game, matchId, guesser);
            } else {
                game.currentTurn = _opponent(game, guesser);
                if (_attempts(game, game.currentTurn) == MAX_GUESSES) {
                    _complete(game, matchId, address(0));
                }
            }
        }

        game.pendingGuess = false;
        game.pendingGuessValidity = ebool.wrap(bytes32(0));
        game.pendingGuessSolved = ebool.wrap(bytes32(0));
        game.pendingExact = euint8.wrap(bytes32(0));
        game.pendingMisplaced = euint8.wrap(bytes32(0));
        game.pendingWrong = euint8.wrap(bytes32(0));
    }

    /// @notice Returns public match metadata without exposing secrets or feedback values.
    /// @param matchId The match identifier.
    /// @return playerA The match creator.
    /// @return playerB The joined opponent.
    /// @return currentTurn The player currently allowed to guess.
    /// @return winner The winner, or the zero address if there is none.
    /// @return createdAt The match creation timestamp.
    /// @return completedAt The match completion timestamp.
    /// @return attemptsA The number of valid guesses by player A.
    /// @return attemptsB The number of valid guesses by player B.
    /// @return status The match state.
    function getMatch(
        uint256 matchId
    )
        external
        view
        returns (
            address playerA,
            address playerB,
            address currentTurn,
            address winner,
            uint64 createdAt,
            uint64 completedAt,
            uint8 attemptsA,
            uint8 attemptsB,
            MatchStatus status
        )
    {
        MatchData storage game = _getMatch(matchId);
        return (
            game.playerA,
            game.playerB,
            game.currentTurn,
            game.winner,
            game.createdAt,
            game.completedAt,
            game.attemptsA,
            game.attemptsB,
            game.status
        );
    }

    /// @notice Returns a publicly decryptable secret-validity handle while verification is pending.
    /// @param matchId The match identifier.
    /// @param player The player whose secret is being validated.
    function getSecretValidation(uint256 matchId, address player) external view returns (ebool) {
        MatchData storage game = _getMatch(matchId);
        _requireParticipant(game, player);
        if (!secretSubmitted[matchId][player] || secretValidationComplete[matchId][player]) {
            revert InvalidMatchState();
        }
        return _secretValidation(game, player);
    }

    /// @notice Returns publicly decryptable validity and solved handles for the current guess.
    /// @param matchId The match identifier.
    /// @return validity Whether the encrypted guess contains unique in-range symbols.
    /// @return solved Whether the encrypted guess exactly matches the secret.
    function getPendingGuessValidation(uint256 matchId) external view returns (ebool validity, ebool solved) {
        MatchData storage game = _getMatch(matchId);
        if (!game.pendingGuess) revert InvalidMatchState();
        if (msg.sender != game.currentTurn) revert InvalidTurn();
        return (game.pendingGuessValidity, game.pendingGuessSolved);
    }

    /// @notice Indicates whether an encrypted guess is awaiting public verification.
    /// @param matchId The match identifier.
    /// @return pending Whether a guess result must be verified before play can continue.
    function hasPendingGuess(uint256 matchId) external view returns (bool pending) {
        return _getMatch(matchId).pendingGuess;
    }

    /// @notice Returns private feedback handles only to the player who made that guess.
    /// @param matchId The match identifier.
    /// @param player The caller's address.
    /// @param attempt The zero-based guess attempt.
    /// @return exact The encrypted count of correct-position symbols.
    /// @return misplaced The encrypted count of correct symbols in wrong positions.
    /// @return wrong The encrypted count of guessed symbols absent from the secret.
    function getFeedback(
        uint256 matchId,
        address player,
        uint8 attempt
    ) external view returns (euint8 exact, euint8 misplaced, euint8 wrong) {
        MatchData storage game = _getMatch(matchId);
        _requireParticipant(game, msg.sender);
        if (player != msg.sender || !(attempt < _attempts(game, player))) revert InvalidMatchState();
        return (
            _exactFeedback[matchId][player][attempt],
            _misplacedFeedback[matchId][player][attempt],
            _wrongFeedback[matchId][player][attempt]
        );
    }

    function _storeSecret(MatchData storage game, address player, euint8[4] memory secret) private {
        for (uint8 i = 0; i < CODE_LENGTH; ++i) {
            if (player == game.playerA) game.secretA[i] = secret[i];
            else game.secretB[i] = secret[i];
        }
    }

    function _computeFeedback(
        MatchData storage game,
        address opponent,
        externalEuint8[4] calldata encryptedGuess,
        bytes calldata inputProof
    ) private returns (ebool valid, euint8 exact, euint8 misplaced, euint8 wrong) {
        (euint8[4] memory guess, ebool isValid) = _decodeGuess(encryptedGuess, inputProof);
        valid = isValid;
        exact = FHE.asEuint8(0);
        euint8 totalMatches = FHE.asEuint8(0);

        for (uint8 i = 0; i < CODE_LENGTH; ++i) {
            (euint8 positionExact, euint8 positionMatches) = _positionFeedback(game, opponent, guess, i);
            exact = FHE.add(exact, positionExact);
            totalMatches = FHE.add(totalMatches, positionMatches);
        }

        misplaced = FHE.sub(totalMatches, exact);
        wrong = FHE.sub(FHE.asEuint8(CODE_LENGTH), totalMatches);
    }

    function _decodeGuess(
        externalEuint8[4] calldata encryptedGuess,
        bytes calldata inputProof
    ) private returns (euint8[4] memory guess, ebool valid) {
        valid = FHE.asEbool(true);
        for (uint8 i = 0; i < CODE_LENGTH; ++i) {
            guess[i] = FHE.fromExternal(encryptedGuess[i], inputProof);
            valid = FHE.and(valid, FHE.lt(guess[i], SYMBOL_COUNT));
            for (uint8 j = 0; j < i; ++j) {
                valid = FHE.and(valid, FHE.ne(guess[i], guess[j]));
            }
        }
    }

    function _positionFeedback(
        MatchData storage game,
        address opponent,
        euint8[4] memory guess,
        uint8 position
    ) private returns (euint8 exact, euint8 totalMatches) {
        exact = FHE.asEuint8(FHE.eq(guess[position], _secretAt(game, opponent, position)));
        totalMatches = FHE.asEuint8(0);
        for (uint8 j = 0; j < CODE_LENGTH; ++j) {
            totalMatches = FHE.add(totalMatches, FHE.asEuint8(FHE.eq(guess[position], _secretAt(game, opponent, j))));
        }
    }

    function _secretValidation(MatchData storage game, address player) private view returns (ebool) {
        return player == game.playerA ? game.pendingSecretAValidation : game.pendingSecretBValidation;
    }

    function _secretAt(MatchData storage game, address player, uint8 position) private view returns (euint8) {
        return player == game.playerA ? game.secretA[position] : game.secretB[position];
    }

    function _attempts(MatchData storage game, address player) private view returns (uint8) {
        return player == game.playerA ? game.attemptsA : game.attemptsB;
    }

    function _setAttempts(MatchData storage game, address player, uint8 attempts) private {
        if (player == game.playerA) game.attemptsA = attempts;
        else game.attemptsB = attempts;
    }

    function _opponent(MatchData storage game, address player) private view returns (address) {
        return player == game.playerA ? game.playerB : game.playerA;
    }

    function _complete(MatchData storage game, uint256 matchId, address winner) private {
        game.status = MatchStatus.Complete;
        game.completedAt = uint64(block.timestamp);
        emit MatchCompleted(matchId, winner, winner == address(0));
    }

    function _requireParticipant(MatchData storage game, address player) private view {
        if (player != game.playerA && player != game.playerB) revert NotParticipant();
    }

    function _getMatch(uint256 matchId) private view returns (MatchData storage game) {
        game = _matches[matchId];
        if (game.playerA == address(0)) revert InvalidMatch();
    }
}
