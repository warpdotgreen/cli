# AGENTS.md — warpdotgreen/cli

Guidance for coding agents. Read this before changing anything. This repo holds
user funds' security: a wrong signature, puzzle hash or contract byte is not a
bug report, it is a loss or a frozen transfer.

## What this repo is

The core of warp.green, a Chia <-> EVM (Ethereum `eth`, Base `bse`) messaging
bridge secured by an m-of-n validator set. One repo, three things:

1. **On-chain code** — Chialisp puzzles (`puzzles/`, `include/`) and Solidity
   contracts (`contracts/`). Already deployed on mainnet; the bridge apps are
   immutable, only the portal is upgradeable (by the cold-key multisig).
2. **Validator node** — `python3 cli.py listen`: follows the three chains,
   applies the spend policy, signs messages with the validator's hot keys and
   publishes the signatures on Nostr.
3. **Operator tooling** — `keys`, `deployment`, `rekey`, `control`, `ffs`
   command groups (key generation, deployment calldata, portal rekey with cold
   keys, emergency stop/start, manual relay).

Sibling repos (same GitHub org, checked out next to this one): `watcher`
(indexer/API; **imports this repo's Python policy code**), `warp-ui` (web app;
**embeds copies of the compiled puzzles and decodes our signature format**),
`attestations-api`, `monitoring`, `docs` (docs.warp.green), `tokenAssets`.

Default branch: `master`. CI and the published Docker image both hang off it.

## Commands (verified)

Run everything from the repo root: puzzles, `config.json`, `data.db`, `stops`
and `artifacts/` are all opened by relative path.

```bash
# Python 3.11 (CI and Dockerfile use 3.11; README says 3.10/3.11)
python3 -m venv venv && source venv/bin/activate
pip install --extra-index-url https://pypi.chia.net/simple/ chia-dev-tools==1.2.5
pip install -r requirements.txt

# Solidity (CI and Dockerfile use Node 18)
npm ci                                   # CI uses `npm install`
cp hardhat.config.example.ts hardhat.config.ts   # gitignored; required
npx hardhat compile                      # writes artifacts/ + typechain-types/

# Tests
./test.sh                                # = pytest tests/ -s -v --durations 0 -W ignore::DeprecationWarning
./test.sh <expr>                         # same, with -k <expr>
npx hardhat test
npx hardhat coverage                     # CI fails unless contracts/*.sol is 100/100/100/100

# CLI
python3 cli.py --help                    # groups: control deployment ffs keys listen rekey
```

Notes from actually running them:

- **Compile before pytest.** `listen` and the spend policy read
  `artifacts/contracts/Portal.sol/Portal.json` and `artifacts/build-info/*.json`
  at runtime. Without `artifacts/`, several `tests/test_spend_policy.py` tests
  `pytest.skip("WrappedCAT artifacts missing")` instead of failing — a green run
  without artifacts has not tested the bytecode checks.
- `chia-dev-tools==1.2.5` pulls `chia-blockchain==2.2.1`, which imports
  `pkg_resources`. A venv without setuptools (e.g. `uv venv`) fails with
  `ModuleNotFoundError: No module named 'pkg_resources'`; install
  `"setuptools<81"`.
- `pytest` and `pytest-asyncio` are not pinned here; they arrive through
  `chia-dev-tools`.
- `tests/test_portal.py`, `test_wrapped_assets.py`, `test_wrapped_cats.py` boot
  a Chia simulator (`tests/utils.py`) and are slow (minutes). On a heavily
  loaded machine their fixtures time out while farming blocks (`TimeoutError`
  at setup) and Hardhat hooks can hit mocha's 40s timeout; re-run those files
  alone before concluding something is broken. The other test files are pure
  unit tests.
- Hardhat 2 warns on Node > 18 but compiled and ran here on a newer Node; the
  optional native addons (`keccak`, `secp256k1`) may take very long to build and
  are not needed.
- There is **no linter, formatter or type checker** configured for Python,
  Solidity or Chialisp. Do not invent one in an unrelated change; match the
  surrounding style.
- `package.json`'s `npm test` is a placeholder that exits 1. Use `npx hardhat test`.
- `scripts/deploy.ts` is leftover Hardhat boilerplate (deploys a `Lock` contract
  that does not exist). It is not the deploy path. See "Deployment".
- To check that a `.clsp.hex` matches its source, compile to a temp file with
  `clvm_tools_rs.compile_clvm(src, tmp_out, ["include"])` and compare. All 12
  matched with `clvm-tools-rs 0.1.40` at the time of writing. `cdv clsp build`
  overwrites the `.hex` in place.

## Architecture map

```
cli.py                         click entry point; registers the 6 command groups
commands/
  listen.py                    wires MessageBroadcaster + eth/bse/xch followers + height monitors
  followers/eth_follower.py    EthereumFollower (used for eth and bse): MessageSent listener,
                               EIP-712 signer for xch->EVM messages, RPC retry middleware
  followers/xch_follower.py    ChiaFollower: bridging-coin listener, portal singleton follower
                               (used-nonce tracking), BLS signer for EVM->xch messages
  followers/sig.py             encode_signature/decode_signature (wire format) + Nostr broadcaster
  spend_policy.py              pure validation of the four bridge flows + BridgeRoutes config
  policy_runtime.py            RPC-backed policy evaluation, control gate + `stops` file,
                               signer retry scheduling, pinned historical bypass
  control_channel.py           Nostr stop/start decision logic (pure) + relay fetch with quorum
  control.py                   `control stop|start|sign-*|publish-signed-*` commands
  monitoring.py                optional height pings for xch and eth (`monitoring_url`)
  models.py                    SQLite schema (data.db): messages, xch_portal_states
  config.py                    loads ./config.json at import time
  deployment.py                EVM deployment calldata + CREATE2 address prediction, XCH portal launch
  rekey.py                     portal rekey (cold keys), cold-key attestation challenges
  ffs.py                       manual relay of a message to Chia from Nostr signatures
  keys.py                      hot key / Nostr key generation
drivers/                       Python puzzle drivers: portal.py, wrapped_assets.py (ERC-20 -> CAT),
                               wrapped_cats.py (CAT/XCH -> ERC-20), multisig.py, utils.py
puzzles/*.clsp(.hex)           Chialisp sources and the committed compiled hex that is actually loaded
include/*.clib                 shared Chialisp (validator_sigs.clib is the signature check)
contracts/                     Portal.sol (upgradeable, behind TransparentUpgradeableProxy),
                               ERC20Bridge.sol, WrappedCAT.sol, MilliETH.sol, interfaces/, test/ mocks
test/*.ts                      Hardhat tests        tests/*.py   pytest
rpc_server.py                  standalone Flask proxy to a full node (dev helper; not in the Docker image)
```

Message lifecycle in `listen`: a follower's listener waits for
`sign_min_height` confirmations, re-fetches the event/coin to detect reorgs,
runs the spend policy, and inserts a `Message` row. The destination chain's
signer picks up rows with `sig == b''`, re-runs the source-chain policy, checks
the control gate, signs, stores the encoded signature and hands it to
`MessageBroadcaster`.

`Message.sig` is a state machine — keep these exact values:
`b''` unsigned/retry, `b'rejected'` (`REJECTED_SIG`, terminal), `b'used'`
(`SIG_USED_VALUE`, nonce consumed on Chia), anything else = encoded signature.

Policy results (`PolicyResult.kind`): `accept`; `reject` (terminal, writes
`REJECTED_SIG`); `retry` (row stays unsigned, exponential backoff in memory via
`SignerRetryDeadlines`); `hold` (portal implementation codehash mismatch, stays
unsigned).

## Invariants and hazards

### Deployed bytes are frozen

- **Puzzles.** Drivers load `puzzles/**/*.clsp.hex`, not the `.clsp`. Every mod
  hash is baked into mainnet state: the portal singleton, `BRIDGING_PUZZLE_HASH`
  (`a09eb1ea…9037`, also hard-coded in `watcher/config.*.json`), every wrapped
  CAT's asset id (`get_wrapped_tail`), and the locker/unlocker puzzle hashes
  stored in every `WrappedCAT` / `ERC20Bridge` via `initializePuzzleHashes`.
  Changing a `.clsp`, an `include/*.clib`, a `.hex`, or the **order or value of
  curried arguments** in `drivers/` changes those hashes and breaks or strands
  existing deployments. `warp-ui/src/app/bridge/drivers/{portal,erc20bridge,catbridge}.tsx`
  carry byte-identical copies of 11 of the 12 hex files.
- **Solidity.** `solc 0.8.23`, optimizer 200 runs, `@openzeppelin/contracts 5.0.2`
  (lockfile) reproduce the deployed bytecode: the local `Portal` runtime keccak
  equals the `portal_impl_codehash` pinned in `watcher/config.mainnet.json`.
  Editing `Portal.sol`, the compiler settings in `hardhat.config.example.ts`,
  or the OZ versions changes that hash, so validators `hold` every message
  until every operator updates config. Editing `WrappedCAT.sol` (or anything it
  inherits) changes the artifact that `match_wrapped_cat_bytecode` compares
  on-chain code against, so every existing wrapped CAT would be **rejected**.
  It also changes the CREATE2 addresses printed by `deployment get-evm-deployment-data`
  (`DEPLOYMENT_SALT` in `commands/deployment.py` is part of that).
- `BRIDGE_*_SEL` selectors in `policy_runtime.py` are the 4-byte selectors of
  `ERC20Bridge.bridgeToChia/bridgeEtherToChia/bridgeToChiaWithPermit` and
  `WrappedCAT.bridgeBack`. They must follow the Solidity signatures.

### Signed message formats (three implementations must agree)

- **xch -> EVM** (`EthereumFollower.signMessage`): EIP-712, domain
  `name="warp.green Portal"`, `version="1"`, `chainId` read from the RPC,
  `verifyingContract=portal_address`; type
  `Message(bytes32 nonce,bytes3 source_chain,bytes32 source,address destination,bytes32[] contents)`.
  Must match `Portal.sol` (`__EIP712_init`, `MESSAGE_TYPE_HASH`). Signature bytes
  are `v || r || s` (65 bytes); `Portal.receiveMessage` needs exactly
  `signatureThreshold` of them ordered by ascending signer address.
- **EVM -> xch** (`ChiaFollower.signMessage`): `AugSchemeMPL.sign` over
  `sha256tree([source_chain, nonce, source, destination, contents]) || portal_coin_id || agg_sig_data`.
  Must match `process_messages` in `portal_receiver.clsp` and the `AGG_SIG_ME`
  in `include/validator_sigs.clib`. The signature is bound to the current
  portal coin, so `syncPortal` re-signs open messages whenever the portal is spent.
- **Wire/Nostr format** (`followers/sig.py`): `bech32("r", origin(3)+dest(3)+nonce)-bech32("c", coin_id)|""-bech32("s", sig)`,
  published as a kind-1 note with content = the `s` part and tags `r`, `c`.
  `warp-ui` (`decodeSignature`, relay query) and `commands/ffs.py` parse it.
- Chain ids are the 3-byte strings `xch`, `eth`, `bse`, used as config section
  names, DB keys, puzzle curry args and `bytes3` in Solidity. `listen.py`
  hard-codes the three followers.
- Message `contents` are 32-byte words. Chia memos are left-padded/truncated to
  32 bytes in `createMessageFromMemo`; the DB stores them concatenated
  (`join_message_contents` / `split_message_contents`).

### The validator must fail closed

- Validators sign **only** the four known flows (`validate_chia_erc20_unwrap`,
  `validate_chia_cat_wrap`, `validate_evm_erc20_wrap`, `validate_evm_cat_unwrap`).
  Anything else is rejected. A change that widens `accept` can mint or release
  unbacked funds; a change that turns a transient failure into `reject`
  permanently strands a user's transfer (it takes a manual DB edit by every
  validator to undo). When a check cannot be completed, the existing code
  returns `retry`, not `accept` and not `reject` — keep that distinction.
- Policy is evaluated when the message is first seen **and again** right before
  signing (`_recheck_chia_source_policy`, `_recheck_evm_source_policy`). Do not
  remove the recheck or let the stored row substitute for on-chain data.
- The only exception is `eth_historical_recheck_bypass` (`policy_runtime.py`):
  two exact, fully pinned eth rows, expiring `BYPASS_UNTIL` (2027-11-01 UTC).
  Do not generalise it, extend it, or add siblings without an explicit request.
- **Control gate** (`control_allows_start`): signing and broadcasting are
  allowed only when every `stop <id>` note from a stop author is cancelled by a
  `start <id>` from a start author. Relay fetch failure, a relay quorum miss, a
  malformed `stops` file, a failed write to it, or *no stop notes at all* all
  mean stop. It is checked before signing and again before the signature is
  stored/broadcast. Stops are persisted to `./stops` (written in place so a
  Docker bind mount keeps its inode). Never make any of these paths fail open.
- Replay protection: `Portal.usedNonces` on EVM; on Chia the message coin id plus
  `used_chains_and_nonces` in `xch_follower.py` (`check_already_used_chain_and_nonce`,
  `add_chain_and_nonce`) mirroring the portal's spends.
- Reorg handling is deliberate: `sign_min_height` confirmations (L1 block
  numbers for Base, read from the `L1Block` contract and the L1-attributes tx
  at byte offset 28 of its input), double fetch of the event/coin, portal
  rollback to parent in `syncPortal`. Past fixes in `git log` ("XCH follower
  reorg fix", "fix some Base signing issues", "moar fixes (so public RPCs work)")
  were in exactly these paths and in RPC error handling.
- Followers `sys.exit(1)` on unexpected exceptions rather than continuing in an
  unknown state. Do not replace that with a blanket `except: pass`.
- Known, accepted issues are listed in `SECURITY.md` (permissionless
  `initializePuzzleHashes`, duplicate signatures, and the **last validator key
  being skipped by `verify_validator_sigs_step`**, worked around on mainnet by a
  null last key). Do not "fix" these in the puzzle — see "Deployed bytes".

### Keys and secrets

- `config.json` (gitignored) holds the hot private keys in clear text:
  `xch.my_hot_private_key`, `eth.my_hot_private_key`, `bse.my_hot_private_key`,
  `nostr.my_mnemonic`, plus RPC URLs that usually embed API keys. Never commit
  it, print it, or put its values in logs, error strings, tests or PR text.
  `_artifact_load_retry` and `custom_retry_middleware` deliberately keep URLs out
  of their messages.
- Cold keys never touch this machine: `rekey` produces a QR/`message` for a
  hardware wallet; `--use-debug-method` prompts for a mnemonic and exists only
  for testing. `control stop/start/sign-*` prompt for the Nostr key interactively.
- `keys generate-*` print private keys and mnemonics to stdout. Do not run them
  in shared logs or CI.
- Working files written to the cwd and gitignored: `data.db`, `stops`,
  `messages.txt`, `sb.json`, `push_request.json`, `*.data`, `qr.png`,
  `last_spent_portal_coinid`, `hardhat.config.ts`.

## Config and environments

No environment variables and no network switch: **mainnet vs testnet is
entirely `config.json`**. There is no checked-in example; the template in
`docs/validators/deployment.md` is older than the code (see below).

Keys read by `listen` (all required unless marked):

| Section | Keys |
| --- | --- |
| `xch` | `chia_url` *or* `chia_root` (+ optional `chia_hostname`, `chia_port`), `my_hot_private_key`, `agg_sig_data`, `portal_launcher_id`, `per_message_toll`, `min_height`, `sign_min_height`, optional `monitoring_url` |
| `eth`, `bse` | `rpc_url`, `my_hot_private_key`, `portal_address` (the proxy), `erc20_bridge_address`, `millieth_address` (falls back to `weth_address`), `portal_impl_codehash`, `min_height`, `sign_min_height`; `bse` also `l1_block_contract_address`; `eth` optional `monitoring_url` |
| `nostr` | `my_mnemonic`, `relays`, `control_stop_authors`, `control_start_authors` (non-empty, disjoint, 64-hex pubkeys), optional `control_relays` (defaults to `relays`), optional `control_relay_quorum` (default 5) |

Operator commands additionally read `xch.portal_threshold`, `xch.portal_keys`,
`xch.multisig_threshold`, `xch.multisig_keys`, `<evm>.hot_addresses`,
`<evm>.portal_threshold`, `<evm>.deployer_safe_address`,
`<evm>.create_call_address`, `<evm>.wei_per_message_toll`, `nostr.pubkeys`.

Network-specific values to get right: `xch.agg_sig_data` (per-network constant appended to
every BLS message; both values are in `docs/validators/deployment.md`),
`rpc_url` (the EIP-712 `chainId` comes from whatever the RPC reports),
`portal_launcher_id`, all contract addresses, `portal_impl_codehash`,
`sign_min_height` (docs: xch 32 mainnet / 5 testnet; eth and bse 64 mainnet).
Hard-coded network bits in code: `rekey.py` encodes the cold-key address with
the `xch` prefix; `payout_structure.json` (unused by code) holds a `txch` address.

Adding a required config key breaks every running validator on upgrade
(`BridgeRoutes.from_config` / `load_control_config` raise at startup). Give new
keys a safe default or coordinate the rollout, and update `docs`.

## Deployment and CI

- `.github/workflows/tests.yml` (push/PR to `master`): pytest, `hardhat test`,
  then the 100% coverage gate on `contracts/`.
- `.github/workflows/build.yml` (push/PR to `master`, releases): builds the
  `Dockerfile` and pushes `ghcr.io/warpdotgreen/cli` tagged with the branch
  (`:master`), `pr-N`, or the release version. The README tells validators to
  run `ghcr.io/warpdotgreen/cli:master`, so **merging to `master` publishes the
  image operators pull**. Treat every merge as a release.
- The `Dockerfile` copies a fixed list of paths (`puzzles include contracts
  l1_block_abi.json test.sh scripts drivers commands test tests cli.py`). A new
  top-level module, data file or directory needed at runtime must be added
  there or the image breaks. Runtime state is bind-mounted: `/app/config.json`,
  `/app/data.db`, `/app/stops`.
- Contracts are **not** deployed with Hardhat (the example config defines no
  networks). `deployment get-evm-deployment-data` / `get-wrapped-cat-deployment-data`
  print CreateCall `performCreate2` calldata and predicted addresses for the
  validators' Safe to execute; `launch-xch-portal` and `rekey broadcast-spend`
  write `sb.json`/`push_request.json` for a human to push. Agents must not
  broadcast transactions, push spend bundles, or publish Nostr control notes.
- `data.db` schema is created with `Base.metadata.create_all` — there are no
  migrations. Changing a column in `commands/models.py` does not alter existing
  validator databases.

## Cross-repo contracts

| Consumer | Depends on |
| --- | --- |
| `watcher/watchers/cli_policy.py` | imports `evaluate_chia_message_policy`, `evaluate_evm_message_policy` (incl. the `verify_balance_diff` kwarg), `load_block_spends` from `commands.policy_runtime` and `BridgeRoutes`, `PolicyResult` from `commands.spend_policy`, from a sibling `../cli` checkout with cwd switched to it; builds `BridgeRoutes.from_config` with keys `portal_launcher_id`, `portal_address`, `erc20_bridge_address`, `millieth_address`, `portal_impl_codehash`. Renaming, re-signaturing or adding import-time side effects to these breaks the watcher. |
| `watcher` | `MessageSent(bytes32,address,bytes3,bytes32,bytes32[])` event topic, `BRIDGING_PUZZLE_HASH` and `portal_impl_codehash` in its config files |
| `warp-ui` | compiled puzzle hex (`src/app/bridge/drivers/*.tsx`), contract ABIs (`abis.tsx`), signature wire format + Nostr tags (`decodeSignature` in `portal.tsx`) |
| `attestations-api/main.py` | byte-identical copy of `get_attestation_message` from `commands/rekey.py` |
| `commands/ffs.py` | watcher API `GET {watcher}/messages?source_chain=&nonce=` (default `https://watcher-api.warp.green/`) |
| `monitoring` | `commands/monitoring.py` reproduces `monitor-chia.sh` / `monitor-eth.sh` ping URLs |
| `docs` | `docs/validators/*` describe config and operator commands; `docs/developers/contract-addresses.md` lists deployments |

## Conventions

- Python: click command groups, one module per group in `commands/`; async
  commands use `@async_func` (and `@with_node` for a full-node client) from
  `commands/cli_wrappers.py`. Older modules use camelCase methods and bare
  `except:`; newer ones (`spend_policy`, `policy_runtime`, `control_channel`,
  `monitoring`) are typed, snake_case, pure-where-possible with injected I/O,
  and have dense unit tests. Write new code in the newer style.
- Bytes everywhere: chain ids, nonces, addresses are `bytes` in Python and
  `BLOB` in SQLite; hex only at the config/CLI/log boundary.
- Logging via `logging` with a `"<chain> <component>: …"` prefix; policy
  outcomes log as `REJECTED|RETRY|HOLD <chain>-<nonce>: <reason>`.
- Tests: pytest classes per flow in `tests/`; Hardhat tests per contract in
  `test/`. The policy and control modules are densely unit-tested — add a
  case for every new accept/reject/retry path, and keep Solidity coverage at 100%.
- Commits are short, lower-case, informal subject lines; work lands through PRs
  merged into `master`.

## What not to do

- Do not edit `puzzles/`, `include/`, `contracts/` (non-test), compiler
  settings, or OpenZeppelin versions unless the task is explicitly a new
  on-chain deployment or portal upgrade, and say so loudly in the PR.
- Do not regenerate `.clsp.hex` files "to be safe" or bump `chia-dev-tools`,
  `web3`, `nostr-sdk`, `hardhat`, or `@openzeppelin/*` as drive-by changes.
  `npm audit fix` is not a safe drive-by here.
- Do not loosen a policy check, the control gate, confirmation depths, or the
  recheck-before-sign to make a test or a stuck message pass.
- Do not commit `config.json`, `data.db`, `stops`, `hardhat.config.ts`, or any
  key material; do not run `listen`, `deployment`, `rekey broadcast-spend`,
  `ffs` or `control` against real networks from an agent session.
- Do not rename or change the signature of anything listed under "Cross-repo
  contracts" without changing the consumer in the same piece of work.
- Do not "fix" the issues `SECURITY.md` lists as known.

## Known stale spots

- `docs/validators/deployment.md`'s config template lacks `portal_impl_codehash`,
  `millieth_address`, `nostr.control_*`, `monitoring_url` and the `stops` file,
  all of which the current code requires or uses.
- `scripts/deploy.ts`, `payout_structure.json`, `package.json` `test` script and
  the `homepage`/`bugs` URLs in `package.json` are leftovers.
- `Dockerfile` runs `source venv/bin/activate` in its own layer, so packages are
  installed into the image's system Python, not the venv.
