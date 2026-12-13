import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  const deployedVEILCODE = await deploy("VEILCODE", {
    from: deployer,
    log: true,
  });

  console.log(`VEILCODE contract: `, deployedVEILCODE.address);
};
export default func;
func.id = "deploy_veilcode";
func.tags = ["VEILCODE"];
