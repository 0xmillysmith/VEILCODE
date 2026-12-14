import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { VEILCODE, VEILCODE__factory } from "../types";

type TestPlayers = {
  alice: HardhatEthersSigner;
  bob: HardhatEthersSigner;
  outsider: HardhatEthersSigner;
};

async function encryptCode(contractAddress: string, signer: HardhatEthersSigner, code: number[]) {
  const input = fhevm.createEncryptedInput(contractAddress, signer.address);
  code.forEach((symbol) => input.add8(symbol));
  const encrypted = await input.encrypt();
  const [first, second, third, fourth] = encrypted.handles;
  if (!first || !second || !third || !fourth) {
    throw new Error("FHEVM did not return four encrypted code handles");
  }
  const handles: [Uint8Array, Uint8Array, Uint8Array, Uint8Array] = [first, second, third, fourth];
  return { ...encrypted, handles };
}

async function verifyPublicBool(
  contract: VEILCODE,
  handle: string,
  verify: (abiEncodedCleartexts: string, proof: string) => Promise<unknown>,
) {
  const result = await fhevm.publicDecrypt([handle]);
  await verify(result.abiEncodedClearValues, result.decryptionProof);
}

async function resolveGuess(contract: VEILCODE, matchId: bigint, player: HardhatEthersSigner) {
  const [validityHandle, solvedHandle] = await contract.connect(player).getPendingGuessValidation(matchId);
  const result = await fhevm.publicDecrypt([validityHandle, solvedHandle]);
  await (
    await contract.connect(player).verifyGuess(matchId, result.abiEncodedClearValues, result.decryptionProof)
  ).wait();
}

async function decryptFeedback(contract: VEILCODE, matchId: bigint, player: HardhatEthersSigner, attempt: number) {
  const [exact, misplaced, wrong] = await contract.connect(player).getFeedback(matchId, player.address, attempt);
  const address = await contract.getAddress();
  const values = await Promise.all(
    [exact, misplaced, wrong].map((handle) => fhevm.userDecryptEuint(FhevmType.euint8, handle, address, player)),
  );
  return { exact: values[0], misplaced: values[1], wrong: values[2] };
}

async function createReadyMatch(players: TestPlayers) {
  const factory = (await ethers.getContractFactory("VEILCODE")) as VEILCODE__factory;
  const contract = (await factory.deploy()) as VEILCODE;
  await contract.waitForDeployment();
  const address = await contract.getAddress();
  const matchId = await contract.nextMatchId();

  await (await contract.connect(players.alice).createMatch()).wait();
  await (await contract.connect(players.bob).joinMatch(matchId)).wait();

  for (const [player, code] of [
    [players.alice, [0, 1, 2, 3]],
    [players.bob, [5, 4, 3, 2]],
  ] as const) {
    const encrypted = await encryptCode(address, player, [...code]);
    await (await contract.connect(player).submitSecret(matchId, encrypted.handles, encrypted.inputProof)).wait();

    const validationHandle = await contract.getSecretValidation(matchId, player.address);
    await verifyPublicBool(contract, validationHandle, (cleartexts, proof) =>
      contract.connect(players.outsider).verifySecret(matchId, player.address, cleartexts, proof),
    );
  }

  return { contract, address, matchId };
}

describe("VEILCODE", function () {
  let players: TestPlayers;

  before(async function () {
    if (!fhevm.isMock) {
      console.warn("VEILCODE unit tests require the local FHEVM mock network");
      this.skip();
    }

    const signers = await ethers.getSigners();
    players = { alice: signers[0], bob: signers[1], outsider: signers[2] };
  });

  it("creates and joins a match, and validates encrypted unique secrets before starting", async function () {
    const factory = (await ethers.getContractFactory("VEILCODE")) as VEILCODE__factory;
    const contract = (await factory.deploy()) as VEILCODE;
    await contract.waitForDeployment();
    const address = await contract.getAddress();
    const matchId = await contract.nextMatchId();

    await (await contract.connect(players.alice).createMatch()).wait();
    await expect(contract.connect(players.alice).joinMatch(matchId)).to.be.revertedWithCustomError(
      contract,
      "InvalidMatchState",
    );
    await (await contract.connect(players.bob).joinMatch(matchId)).wait();
    const outsiderSecret = await encryptCode(address, players.outsider, [0, 1, 2, 3]);
    await expect(
      contract.connect(players.outsider).submitSecret(matchId, outsiderSecret.handles, outsiderSecret.inputProof),
    ).to.be.revertedWithCustomError(contract, "NotParticipant");

    const duplicateSecret = await encryptCode(address, players.alice, [0, 1, 1, 3]);
    await (
      await contract.connect(players.alice).submitSecret(matchId, duplicateSecret.handles, duplicateSecret.inputProof)
    ).wait();
    const invalidHandle = await contract.getSecretValidation(matchId, players.alice.address);
    await verifyPublicBool(contract, invalidHandle, (cleartexts, proof) =>
      contract.connect(players.outsider).verifySecret(matchId, players.alice.address, cleartexts, proof),
    );

    expect(await contract.secretValidationComplete(matchId, players.alice.address)).to.equal(true);
    expect(await contract.secretReady(matchId, players.alice.address)).to.equal(false);
    expect((await contract.getMatch(matchId)).status).to.equal(2n);
    expect((await contract.getMatch(matchId)).winner).to.equal(players.bob.address);
    await expect(
      contract.connect(players.alice).submitSecret(matchId, duplicateSecret.handles, duplicateSecret.inputProof),
    ).to.be.revertedWithCustomError(contract, "InvalidMatchState");
  });

  it("alternates turns, caps each player at five guesses, and completes a full match as a draw", async function () {
    const { contract, address, matchId } = await createReadyMatch(players);
    const guesses = [
      { player: players.alice, code: [0, 1, 2, 4] },
      { player: players.bob, code: [4, 5, 0, 1] },
    ] as const;

    for (let turn = 0; turn < 10; turn++) {
      const { player, code } = guesses[turn % guesses.length];
      const encrypted = await encryptCode(address, player, [...code]);
      await (await contract.connect(player).submitGuess(matchId, encrypted.handles, encrypted.inputProof)).wait();
      await resolveGuess(contract, matchId, player);
    }

    const game = await contract.getMatch(matchId);
    expect(game.status).to.equal(2n);
    expect(game.winner).to.equal(ethers.ZeroAddress);
    expect(game.attemptsA).to.equal(5n);
    expect(game.attemptsB).to.equal(5n);

    const extraGuess = await encryptCode(address, players.alice, [0, 1, 2, 4]);
    await expect(
      contract.connect(players.alice).submitGuess(matchId, extraGuess.handles, extraGuess.inputProof),
    ).to.be.revertedWithCustomError(contract, "InvalidMatchState");
    const opponentExtraGuess = await encryptCode(address, players.bob, [4, 5, 0, 1]);
    await expect(
      contract.connect(players.bob).submitGuess(matchId, opponentExtraGuess.handles, opponentExtraGuess.inputProof),
    ).to.be.revertedWithCustomError(contract, "InvalidMatchState");
  });

  it("returns all three encrypted feedback values privately to the guessing player", async function () {
    const { contract, address, matchId } = await createReadyMatch(players);
    expect((await contract.getMatch(matchId)).status).to.equal(1n);
    expect((await contract.getMatch(matchId)).currentTurn).to.equal(players.alice.address);

    const encryptedGuess = await encryptCode(address, players.alice, [5, 3, 4, 0]);
    await expect(
      contract.connect(players.bob).submitGuess(matchId, encryptedGuess.handles, encryptedGuess.inputProof),
    ).to.be.revertedWithCustomError(contract, "InvalidTurn");
    await (
      await contract.connect(players.alice).submitGuess(matchId, encryptedGuess.handles, encryptedGuess.inputProof)
    ).wait();
    await expect(
      contract.connect(players.alice).submitGuess(matchId, encryptedGuess.handles, encryptedGuess.inputProof),
    ).to.be.revertedWithCustomError(contract, "GuessAlreadyPending");
    await expect(contract.connect(players.bob).getPendingGuessValidation(matchId)).to.be.revertedWithCustomError(
      contract,
      "InvalidTurn",
    );
    const [validityHandle, solvedHandle] = await contract.getPendingGuessValidation(matchId);
    const result = await fhevm.publicDecrypt([validityHandle, solvedHandle]);
    await (
      await contract
        .connect(players.outsider)
        .verifyGuess(matchId, result.abiEncodedClearValues, result.decryptionProof)
    ).wait();

    const [exact, misplaced, wrong] = await contract
      .connect(players.alice)
      .getFeedback(matchId, players.alice.address, 0);
    expect(await fhevm.userDecryptEuint(FhevmType.euint8, exact, address, players.alice)).to.equal(1n);
    expect(await fhevm.userDecryptEuint(FhevmType.euint8, misplaced, address, players.alice)).to.equal(2n);
    expect(await fhevm.userDecryptEuint(FhevmType.euint8, wrong, address, players.alice)).to.equal(1n);

    for (const handle of [exact, misplaced, wrong]) {
      let opponentDecryptFailed = false;
      try {
        await fhevm.userDecryptEuint(FhevmType.euint8, handle, address, players.bob);
      } catch {
        opponentDecryptFailed = true;
      }
      expect(opponentDecryptFailed).to.equal(true);
    }

    await expect(
      contract.connect(players.bob).getFeedback(matchId, players.alice.address, 0),
    ).to.be.revertedWithCustomError(contract, "InvalidMatchState");
    await expect(
      contract.connect(players.outsider).getFeedback(matchId, players.alice.address, 0),
    ).to.be.revertedWithCustomError(contract, "NotParticipant");
    expect((await contract.getMatch(matchId)).currentTurn).to.equal(players.bob.address);
    expect((await contract.getMatch(matchId)).attemptsA).to.equal(1n);
  });

  it("computes four misplaced symbols and the maximum possible two wrong symbols", async function () {
    const cases = [
      { guess: [4, 3, 2, 5], expected: { exact: 0n, misplaced: 4n, wrong: 0n } },
      { guess: [0, 1, 5, 4], expected: { exact: 0n, misplaced: 2n, wrong: 2n } },
    ] as const;

    for (const testCase of cases) {
      const { contract, address, matchId } = await createReadyMatch(players);
      const encryptedGuess = await encryptCode(address, players.alice, [...testCase.guess]);
      await (
        await contract.connect(players.alice).submitGuess(matchId, encryptedGuess.handles, encryptedGuess.inputProof)
      ).wait();
      await resolveGuess(contract, matchId, players.alice);

      expect(await decryptFeedback(contract, matchId, players.alice, 0)).to.deep.equal(testCase.expected);
    }
  });

  it("verifies the winner publicly without revealing either secret", async function () {
    const { contract, address, matchId } = await createReadyMatch(players);
    const encryptedGuess = await encryptCode(address, players.alice, [5, 4, 3, 2]);
    await (
      await contract.connect(players.alice).submitGuess(matchId, encryptedGuess.handles, encryptedGuess.inputProof)
    ).wait();
    const [validityHandle, solvedHandle] = await contract.getPendingGuessValidation(matchId);
    const result = await fhevm.publicDecrypt([validityHandle, solvedHandle]);
    await (
      await contract
        .connect(players.outsider)
        .verifyGuess(matchId, result.abiEncodedClearValues, result.decryptionProof)
    ).wait();

    const game = await contract.getMatch(matchId);
    expect(game.status).to.equal(2n);
    expect(game.winner).to.equal(players.alice.address);
    expect(game.attemptsA).to.equal(1n);
    expect(await decryptFeedback(contract, matchId, players.alice, 0)).to.deep.equal({
      exact: 4n,
      misplaced: 0n,
      wrong: 0n,
    });
    await expect(
      contract.connect(players.bob).submitGuess(matchId, encryptedGuess.handles, encryptedGuess.inputProof),
    ).to.be.revertedWithCustomError(contract, "InvalidMatchState");
  });

  it("does not consume a turn for a duplicate-symbol guess", async function () {
    const { contract, address, matchId } = await createReadyMatch(players);
    const duplicateGuess = await encryptCode(address, players.alice, [5, 5, 3, 2]);
    await (
      await contract.connect(players.alice).submitGuess(matchId, duplicateGuess.handles, duplicateGuess.inputProof)
    ).wait();
    const [validityHandle, solvedHandle] = await contract.getPendingGuessValidation(matchId);
    const result = await fhevm.publicDecrypt([validityHandle, solvedHandle]);
    await (
      await contract
        .connect(players.outsider)
        .verifyGuess(matchId, result.abiEncodedClearValues, result.decryptionProof)
    ).wait();

    const game = await contract.getMatch(matchId);
    expect(game.currentTurn).to.equal(players.alice.address);
    expect(game.attemptsA).to.equal(0n);
    await expect(
      contract.connect(players.alice).getFeedback(matchId, players.alice.address, 0),
    ).to.be.revertedWithCustomError(contract, "InvalidMatchState");
  });
});
