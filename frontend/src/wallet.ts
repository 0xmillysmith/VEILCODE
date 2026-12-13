import { createConfig, http, injected } from "wagmi";
import { sepolia } from "wagmi/chains";

export const walletConfig = createConfig({
  chains: [sepolia],
  connectors: [injected()],
  transports: {
    [sepolia.id]: http(),
  },
});
