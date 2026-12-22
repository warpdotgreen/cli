import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import hardhatToolboxMochaEthersPlugin from "@nomicfoundation/hardhat-toolbox-mocha-ethers";
import { defineConfig } from "hardhat/config";
import { definePlugin } from "hardhat/plugins";

// Hardhat 3 names npm sources as `npm/<pkg>@<version>/...` and injects
// remappings. Both end up in solc's metadata hash, which is appended to every
// contract's runtime bytecode and pinned by deployed contracts. Rewrite the
// solc input to Hardhat 2's legacy source names and settings so compiled
// bytecode (including metadata hashes) stays identical.
function toLegacySourceName(name: string): string {
  if (name.startsWith("project/")) {
    return name.slice("project/".length);
  }
  const match = /^npm\/((?:@[^/]+\/)?[^@]+)@[^/]+\/(.*)$/.exec(name);
  if (match !== null) {
    return `${match[1]}/${match[2]}`;
  }
  return name;
}

function withHexPrefix(value: string | undefined): string {
  if (value === undefined || value.length === 0) {
    return "0x";
  }
  return value.startsWith("0x") ? value : `0x${value}`;
}

const legacyArtifactsPlugin = definePlugin({
  id: "legacy-source-names-and-artifacts",
  hookHandlers: {
    solidity: async () => ({
      default: async () => ({
        invokeSolc: async (
          context: any,
          compiler: any,
          solcInput: any,
          solcConfig: any,
          next: any,
        ) => {
          const reverseNames = new Map<string, string>();
          const legacySources: Record<string, any> = {};
          for (const [name, source] of Object.entries<any>(solcInput.sources)) {
            const legacyName = toLegacySourceName(name);
            reverseNames.set(legacyName, name);
            legacySources[legacyName] = source;
          }
          const legacyInput = {
            ...solcInput,
            sources: legacySources,
            settings: { ...solcInput.settings, remappings: [] },
          };
          const output = await next(context, compiler, legacyInput, solcConfig);
          const remap = (obj: Record<string, any> | undefined) => {
            if (obj === undefined) return obj;
            const result: Record<string, any> = {};
            for (const [name, value] of Object.entries(obj)) {
              result[reverseNames.get(name) ?? name] = value;
            }
            return result;
          };
          output.contracts = remap(output.contracts);
          output.sources = remap(output.sources);
          return output;
        },
        processArtifactsAfterSuccessfulBuild: async (context: any) => {
          if (context.globalOptions.coverage) {
            return;
          }
          const artifactsDir = path.join(context.config.paths.root, "artifacts");
          const buildInfoDir = path.join(artifactsDir, "build-info");
          let buildInfoFiles: string[];
          try {
            buildInfoFiles = await readdir(buildInfoDir);
          } catch {
            return;
          }
          for (const fileName of buildInfoFiles) {
            if (fileName.startsWith("legacy-build-info")) {
              await unlink(path.join(buildInfoDir, fileName));
            }
          }
          let buildIndex = 0;
          for (const fileName of buildInfoFiles) {
            if (fileName.startsWith("legacy-") || fileName.endsWith(".output.json")) {
              continue;
            }
            const inputPath = path.join(buildInfoDir, fileName);
            const outputPath = path.join(
              buildInfoDir,
              `${fileName.slice(0, -".json".length)}.output.json`,
            );
            let inputData: any;
            let outputData: any;
            try {
              inputData = JSON.parse(await readFile(inputPath, "utf8"));
              outputData = JSON.parse(await readFile(outputPath, "utf8"));
            } catch {
              continue;
            }
            if (inputData.input === undefined || outputData.output === undefined) {
              continue;
            }
            const h3SourceNames = new Map<string, string>();
            const legacySources: Record<string, any> = {};
            for (const [name, source] of Object.entries<any>(
              inputData.input.sources ?? {},
            )) {
              const legacyName = toLegacySourceName(name);
              h3SourceNames.set(legacyName, name);
              legacySources[legacyName] = source;
            }
            const toLegacyMap = (obj: Record<string, any> | undefined) =>
              Object.fromEntries(
                Object.entries(obj ?? {}).map(([name, value]) => [
                  toLegacySourceName(name),
                  value,
                ]),
              );
            const legacyInput = {
              ...inputData.input,
              sources: legacySources,
              settings: { ...inputData.input.settings, remappings: [] },
            };
            const legacyOutput = {
              ...outputData.output,
              contracts: toLegacyMap(outputData.output.contracts),
              sources: toLegacyMap(outputData.output.sources),
            };
            await writeFile(
              path.join(
                buildInfoDir,
                `legacy-build-info-${buildIndex}.output.json`,
              ),
              JSON.stringify({
                id: `legacy-build-info-${buildIndex}`,
                _format: "hh-sol-build-info-1",
                solcLongVersion: inputData.solcLongVersion,
                input: legacyInput,
                output: legacyOutput,
              }),
            );
            buildIndex += 1;
            for (const [sourceName, contracts] of Object.entries<any>(
              legacyOutput.contracts ?? {},
            )) {
              if (sourceName.startsWith("contracts/")) {
                continue;
              }
              for (const [contractName, contract] of Object.entries<any>(contracts)) {
                const artifact = {
                  _format: "hh-sol-artifact-1",
                  contractName,
                  sourceName,
                  abi: contract.abi,
                  bytecode: withHexPrefix(contract.evm?.bytecode?.object),
                  deployedBytecode: withHexPrefix(
                    contract.evm?.deployedBytecode?.object,
                  ),
                  linkReferences: contract.evm?.bytecode?.linkReferences ?? {},
                  deployedLinkReferences:
                    contract.evm?.deployedBytecode?.linkReferences ?? {},
                  buildInfoId: inputData.id,
                  inputSourceName: h3SourceNames.get(sourceName) ?? sourceName,
                };
                const artifactDir = path.join(artifactsDir, sourceName);
                await mkdir(artifactDir, { recursive: true });
                await writeFile(
                  path.join(artifactDir, `${contractName}.json`),
                  JSON.stringify(artifact),
                );
              }
            }
          }
        },
      }),
    }),
  },
});

export default defineConfig({
  plugins: [hardhatToolboxMochaEthersPlugin, legacyArtifactsPlugin],
  typechain: {
    outDir: path.resolve("typechain-types"),
  },
  solidity: {
    profiles: {
      default: {
        version: "0.8.23",
        settings: {
          evmVersion: "paris",
          optimizer: {
            enabled: true,
            runs: 200,
          },
        },
      },
      production: {
        version: "0.8.23",
        settings: {
          evmVersion: "paris",
          optimizer: {
            enabled: true,
            runs: 200,
          },
        },
      },
    },
  },
  coverage: {
    skipFiles: ["contracts/test/**"],
  },
});
