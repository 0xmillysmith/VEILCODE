import { BrowserProvider, type Eip1193Provider } from "ethers";
import type { FhevmInstance } from "@zama-fhe/relayer-sdk/web";
import { toHex } from "viem";

declare global {
  interface Window {
    ethereum?: Eip1193Provider;
  }
}

let instancePromise: Promise<FhevmInstance> | undefined;

export function getFheInstance(): Promise<FhevmInstance> {
  const network = window.ethereum;
  if (!network) {
    throw new Error("A browser wallet is required to initialize the Zama Relayer SDK.");
  }
  if (!instancePromise) {
    instancePromise = import("@zama-fhe/relayer-sdk/web").then(async (sdk) => {
      await sdk.initSDK();
      return sdk.createInstance({
        ...sdk.SepoliaConfig,
        network,
      });
    });
  }
  return instancePromise;
}

export async function encryptCode(contractAddress: string, userAddress: string, code: number[]) {
  if (code.length !== 4 || new Set(code).size !== 4 || code.some((symbol) => symbol < 0 || symbol > 5)) {
    throw new Error("A code must contain four unique symbols from 0 to 5.");
  }

  const instance = await getFheInstance();
  const input = instance.createEncryptedInput(contractAddress, userAddress);
  code.forEach((symbol) => input.add8(symbol));
  const encrypted = await input.encrypt();
  const [first, second, third, fourth] = encrypted.handles;
  if (!first || !second || !third || !fourth) {
    throw new Error("The Zama Relayer SDK did not return four encrypted symbols.");
  }

  const handles: [`0x${string}`, `0x${string}`, `0x${string}`, `0x${string}`] = [
    toHex(first),
    toHex(second),
    toHex(third),
    toHex(fourth),
  ];
  return { handles, inputProof: toHex(encrypted.inputProof) };
}

export async function decryptPublic(handles: [`0x${string}`, ...`0x${string}`[]]) {
  const instance = await getFheInstance();
  return instance.publicDecrypt(handles);
}

export async function decryptFeedback(
  contractAddress: string,
  userAddress: string,
  exactHandle: `0x${string}`,
  wrongHandle: `0x${string}`,
) {
  if (!window.ethereum) throw new Error("A browser wallet is required for private decryption.");
  const instance = await getFheInstance();
  const provider = new BrowserProvider(window.ethereum);
  const signer = await provider.getSigner(userAddress);
  const keypair = instance.generateKeypair();
  const startTimestamp = Math.floor(Date.now() / 1000);
  const durationDays = 1;
  const request = instance.createEIP712(keypair.publicKey, [contractAddress], startTimestamp, durationDays);
  const signature = await signer.signTypedData(
    request.domain,
    {
      UserDecryptRequestVerification: [
        { name: "publicKey", type: "bytes" },
        { name: "contractAddresses", type: "address[]" },
        { name: "startTimestamp", type: "uint256" },
        { name: "durationDays", type: "uint256" },
        { name: "extraData", type: "bytes" },
      ],
    },
    request.message,
  );
  const values = await instance.userDecrypt(
    [
      { handle: exactHandle, contractAddress },
      { handle: wrongHandle, contractAddress },
    ],
    keypair.privateKey,
    keypair.publicKey,
    signature,
    [contractAddress],
    userAddress,
    startTimestamp,
    durationDays,
  );
  const exact = values[exactHandle];
  const wrong = values[wrongHandle];
  if (
    (typeof exact !== "bigint" && typeof exact !== "number" && typeof exact !== "string") ||
    (typeof wrong !== "bigint" && typeof wrong !== "number" && typeof wrong !== "string")
  ) {
    throw new Error("The Relayer returned unexpected private feedback values.");
  }
  return { exact: Number(exact), wrong: Number(wrong) };
}
