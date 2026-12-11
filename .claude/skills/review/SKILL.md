---
name: review
description: Review the current branch's diff against master for the warp.green cli repo (Chialisp puzzles, Solidity contracts, validator node). Use before opening or updating a PR, or when asked to review a branch/PR here. Walks a repo-specific checklist covering frozen on-chain bytes, signature formats, the fail-closed spend policy and control gate, config/mainnet-vs-testnet, cross-repo consumers (watcher, warp-ui, attestations-api), tests, Docker/CI and docs.
---

# /review — warpdotgreen/cli

You are reviewing a change to the code that validators run to sign bridge
messages, and to the puzzles and contracts that custody bridged funds. Assume a
mistake here costs money or freezes transfers. Read `AGENTS.md` first; it
defines the invariants this checklist enforces.

Review only. Do not fix, commit, push, or post comments unless asked.

## 1. Get the diff

```bash
git fetch origin master
git merge-base origin/master HEAD            # base
git diff --stat origin/master...HEAD
git diff origin/master...HEAD                # the review subject
git log --oneline origin/master..HEAD
git status --short                           # uncommitted work is in scope too: git diff HEAD
```

If the user names a PR: `gh pr diff <n> --repo warpdotgreen/cli` and
`gh pr view <n> --repo warpdotgreen/cli`.

Read every changed file in full, not just the hunks — most hazards here are
about what a hunk does to a caller (e.g. a helper used by both the first-seen
check and the recheck-before-sign).

## 2. Classify the change

State which of these the diff touches; it decides how deep each section goes.

- **A. On-chain bytes**: `puzzles/**`, `include/**`, `contracts/**` (except
  `contracts/test/`), `hardhat.config.example.ts`, `package.json` /
  `package-lock.json` (`@openzeppelin/*`, `hardhat`), `chialisp.json`.
- **B. Signing path**: `commands/followers/*`, `commands/spend_policy.py`,
  `commands/policy_runtime.py`, `commands/control_channel.py`, `drivers/**`.
- **C. Operator tooling**: `commands/deployment.py`, `rekey.py`, `ffs.py`,
  `control.py`, `keys.py`.
- **D. Plumbing**: `commands/config.py`, `models.py`, `monitoring.py`,
  `cli_wrappers.py`, `listen.py`, `Dockerfile`, `.github/workflows/*`,
  `requirements.txt`, tests, docs.

Anything in A is **critical by default** until proven byte-neutral.

## 3. Run the checks

From the repo root (see `AGENTS.md` for setup). Report what you ran and the
result; if you could not run something, say so — do not imply it passed.

```bash
cp -n hardhat.config.example.ts hardhat.config.ts && npx hardhat compile
./test.sh                      # confirm no "WrappedCAT artifacts missing" skips
npx hardhat test
npx hardhat coverage           # if contracts/ or test/ changed: contracts/ must be 100/100/100/100
```

If `puzzles/`, `include/` or `drivers/` changed, also prove the committed hex
matches the source and report every hash that moved:

```bash
python - <<'EOF'
import glob, os, tempfile
from clvm_tools_rs import compile_clvm
for f in sorted(glob.glob("puzzles/**/*.clsp", recursive=True)):
    out = tempfile.mktemp(suffix=".hex")
    compile_clvm(os.path.abspath(f), out, [os.path.abspath("include")])
    print("MATCH" if open(out).read().strip() == open(f + ".hex").read().strip() else "DIFF ", f)
EOF
git diff origin/master...HEAD --stat -- 'puzzles/**/*.hex'
python -c "from drivers.portal import BRIDGING_PUZZLE_HASH as h; print(h.hex())"   # must stay a09eb1ea8c6e83c0166801dabcf4a70d361cc7f6d89c4a46bcd400ac57719037
```

If `contracts/Portal.sol`, compiler settings or OZ versions changed, print the
new implementation codehash and compare with `portal_impl_codehash` in
`../watcher/config.mainnet.json`:

```bash
python -c "import json;from web3 import Web3;print(Web3.keccak(hexstr=json.load(open('artifacts/contracts/Portal.sol/Portal.json'))['deployedBytecode']).hex())"
```

## 4. Checklist

Go through every item. Each one ends up either as findings or as an explicit
"considered, N/A — <reason>" line in the report. Do not silently skip any.

### 4.1 Frozen on-chain bytes

- [ ] Does any `.clsp`, `.clib` or `.clsp.hex` change? If so, is this an
      intentional new deployment? Existing mainnet coins/contracts keep the old
      hashes forever: the portal singleton, `BRIDGING_PUZZLE_HASH`, wrapped-CAT
      asset ids (`get_wrapped_tail`), and the locker/unlocker/burn/mint puzzle
      hashes stored on EVM by `initializePuzzleHashes`.
- [ ] `.clsp` changed without its `.hex`, or `.hex` without `.clsp`? Drivers
      load the `.hex` (`drivers/utils.load_clvm_hex`).
- [ ] Any change in `drivers/*.py` to curry **order, arity, or encoding** (e.g.
      `get_cat_burner_puzzle`, `get_cat_minter_puzzle`, `get_locker_puzzle`,
      `get_unlocker_puzzle`, `get_portal_receiver_inner_puzzle`,
      `get_message_coin_puzzle`, the 32-byte left-pad in `get_wrapped_tail`,
      `raw_hash([b"\x01", …])` atoms)? Same effect as changing the puzzle.
- [ ] `Portal.sol` / its imports / solc version / optimizer runs / OZ version
      changed? The implementation codehash moves; every validator's
      `check_portal_impl` returns `hold` until `portal_impl_codehash` is updated
      in every `config.json` and in `watcher/config.*.json`. Is there a rollout
      plan in the PR?
- [ ] `WrappedCAT.sol` (or `ERC20`, `ERC20Permit`, interfaces it uses) changed?
      `match_wrapped_cat_bytecode` compares live contracts to the local
      artifact with immutables masked (`_WRAPPED_CAT_IMMUTABLES` = portal, tip,
      mojoToTokenRatio, otherChain). A different artifact rejects every
      existing wrapped CAT. A new/renamed/re-typed immutable needs
      `_classify_wrapped_cat_immutables` and `_wrapped_cat_value_words` updated.
- [ ] Function signatures of `ERC20Bridge.bridgeToChia`, `bridgeEtherToChia`,
      `bridgeToChiaWithPermit`, `WrappedCAT.bridgeBack` changed? Then
      `BRIDGE_TO_CHIA_SEL`, `BRIDGE_ETHER_SEL`, `BRIDGE_PERMIT_SEL`,
      `BRIDGE_BACK_SEL` and the ABI fragments (`BRIDGE_ABI`, `WRAPPED_CAT_ABI`,
      `PORTAL_ABI`, `ERC20_ABI`) in `policy_runtime.py` must follow.
- [ ] `MessageSent` / `MessageReceived` event shape changed? `eth_follower.py`
      (`eventObjectToMessage`, `getEventByIntNonce`), `decode_message_sent_fields`,
      the watcher's `MESSAGE_SENT_TOPIC` and the UI ABI all depend on it.
- [ ] `DEPLOYMENT_SALT` or constructor argument encoding in
      `commands/deployment.py` changed? Predicted CREATE2 addresses change;
      validators compare those against what validator 0 proposes.
- [ ] Solidity: upgradeable-storage layout of `Portal` preserved (no reordering
      or inserting before `ethNonce`, `usedNonces`, `supportedChains`,
      `messageToll`, `isSigner`, `signatureThreshold`)? `pragma solidity 0.8.23`
      still exact?
- [ ] Does the change "fix" something `SECURITY.md` lists as a known issue
      (permissionless `initializePuzzleHashes`, duplicate sigs, last validator
      key skipped in `include/validator_sigs.clib`)? Flag it; mainnet relies on
      the documented workaround, not on the code changing.

### 4.2 Signatures and message formats

- [ ] EIP-712 in `EthereumFollower.signMessage` still equals `Portal.sol`:
      domain `("warp.green Portal", "1", chainId, portal proxy)`, type string
      and field order of `MESSAGE_TYPE_HASH`, `destination` = last 20 bytes,
      `contents` as `bytes32[]`, output `v||r||s` zero-padded to 65 bytes.
- [ ] BLS message in `ChiaFollower.signMessage` still equals
      `portal_receiver.clsp`: `sha256tree([source_chain, nonce, source,
      destination, contents]) + portal_coin_id + agg_sig_data`, `source` reduced
      via `evm_address_from_bytes32`, signed with `AugSchemeMPL`.
- [ ] Is the signature still bound to the current unspent portal coin, and does
      `syncPortal` still re-sign open messages when the portal coin changes?
- [ ] `encode_signature` / `decode_signature` (`followers/sig.py`) unchanged on
      the wire: `r`/`c`/`s` bech32 prefixes, `-` separators, empty coin part for
      xch->EVM, Nostr kind-1 with `r` and `c` tags? Consumers: `warp-ui`
      `decodeSignature`, `commands/ffs.py`.
- [ ] Nothing new can cause signing of the same `(source_chain, nonce)` with
      different contents (double fetch + field compare in `messageListener`,
      `chia_row_matches_verified`, `evm_log_matches_row` still in force)?
- [ ] 3-byte chain ids (`xch`/`eth`/`bse`) and 32-byte content words preserved
      through DB (`join_message_contents`/`split_message_contents`) and padding
      rules (`createMessageFromMemo`, `left_pad_32`, `nonceIntToBytes`)?

### 4.3 Spend policy and fail-closed behaviour

- [ ] For every changed branch in `spend_policy.py` / `policy_runtime.py`: what
      does it return on (a) proof the message is bad, (b) data unavailable /
      RPC error / rate limit / missing artifact, (c) ambiguity? Expected:
      (a) `reject`, (b) and (c) `retry` (or `hold` for portal impl mismatch).
      Flag any path where an exception or missing data can end in `accept`,
      and any path where a transient failure ends in `reject` (terminal:
      `REJECTED_SIG` is written and the row is never signed again).
- [ ] Does anything widen what is accepted — a new source/destination, a
      relaxed equality, a skipped tip/amount/balance-diff check
      (`compute_bridge_tip`, `fetch_token_balance_diff`, `verify_balance_diff`),
      a new parent puzzle besides `CAT_BURNER_MOD` / `LOCKER_MOD`? Require a
      test that the nearest malicious variant is still rejected.
- [ ] Recheck-before-sign intact in both followers
      (`_recheck_chia_source_policy`, `_recheck_evm_source_policy`), and
      `check_portal_impl` still runs before an EVM signature?
- [ ] `eth_historical_recheck_bypass`: untouched, or only narrowed? Any change
      to `BYPASS_UNTIL`, the pinned nonces/contents/source/destination, or a
      new bypass of the same kind is critical and needs explicit owner sign-off.
- [ ] Control gate: can `control_allows_start` now return `True` when relays
      fail, quorum is not met, the `stops` file is unreadable/unwritable, there
      are no stop notes, or a start predates its stop by more than
      `CLOCK_SKEW_SECONDS`? Are both gate checks (before signing, before
      store/broadcast) still present in each `signMessage` and in
      `MessageBroadcaster.send_signature`? Is `_write_stops_file` still an
      in-place write (bind-mounted file)?
- [ ] `Message.sig` state values unchanged (`b''`, `b'rejected'`, `b'used'`,
      encoded sig) and every query that filters on them still correct?
- [ ] Used-nonce tracking (`check_already_used_chain_and_nonce`,
      `add_chain_and_nonce`, the compact `(chain a nonce1 nonce2 …)` format)
      still mirrors `portal_receiver.clsp`'s `chains_and_nonces`?
- [ ] Confirmation depth and reorg handling not weakened: `sign_min_height`
      waits, Base L1-block logic (`l1_block_contract_address`, input offset 28),
      re-fetch after waiting, `syncPortal` rollback and
      `consecutive_portal_rollbacks`.

### 4.4 Input validation, error handling, retries

- [ ] Untrusted inputs are: Chia memos and puzzle reveals, EVM logs/calldata/
      traces, Nostr events, RPC responses, the `stops` file, the watcher API
      response in `ffs.py`. Is every new parse length-checked and wrapped so a
      malformed value cannot crash the listener loop into a restart loop or be
      coerced (`as_atom`, `as_int`, `bytes.fromhex`, slicing) into a valid one?
- [ ] New bare `except:` / `except Exception: pass` hiding a failure in the
      signing path? Conversely, a new uncaught exception inside a follower loop
      (those `sys.exit(1)` on unexpected errors — is exiting right here, or
      should this be a `retry`)?
- [ ] RPC behaviour: `custom_retry_middleware` retries `aiohttp.ClientError` /
      `TimeoutError` forever with a 5s sleep; `is_rpc_rate_limited` /
      `RpcRateLimited` map to `retry`. Does the change add a call that can spin
      hot, hammer a paid RPC (see history: "better rate limits", "coinbase rpc
      retries", "save credits on the watcher"), or block the single event loop
      (`time.sleep`, sync `requests`, sync web3 inside `listen`)?
- [ ] `SignerRetryDeadlines` / `sign_due_unsigned_messages`: backoff still
      capped (`SIGNER_RETRY_MAX_SECONDS`), batch still bounded
      (`SIGNER_BATCH_CAP`), one stuck row cannot starve the rest?
- [ ] Node clients closed on every path (`node.close()` / `await_closed()`),
      DB sessions committed/closed, no new shared mutable state across tasks
      without the existing lock pattern (`unspent_portal_id_lock`).
- [ ] Do error messages or logs now include `rpc_url`, private keys, mnemonics
      or full config? (`_artifact_load_retry` and `custom_retry_middleware`
      keep URLs out of their messages on purpose.)

### 4.5 Keys, secrets, operator safety

- [ ] No key material, `config.json`, `data.db`, `stops`, `hardhat.config.ts`,
      `*.data`, `sb.json`, `push_request.json` added to git; `.gitignore` not
      weakened.
- [ ] Hot keys (`my_hot_private_key`, `nostr.my_mnemonic`) used only for their
      one purpose; nothing sends them or signed-but-ungated data off-box.
- [ ] Cold-key flows (`rekey sign-tx`, `sign-challenge`, QR payload in
      `get_cold_key_signature`) unchanged in what they ask a human to sign?
      `get_rekey_tx_message_to_sign` / `get_portal_rekey_delegated_puzzle`
      must still commit to current *and* new key sets and thresholds.
      `--use-debug-method` not made the default.
- [ ] `control` commands still refuse a key that is not in the matching author
      list, and `publish-signed-*` still validates the event before publishing.
- [ ] Deployment output: predicted addresses, `initializePuzzleHashes` data and
      the "do it in the same batch" warning still printed; nothing auto-broadcasts.

### 4.6 Config, mainnet vs testnet

- [ ] New/renamed/removed `config.json` key? List it. Required keys without a
      default break every validator at startup (`BridgeRoutes.from_config`,
      `load_control_config`, `get_config_item` raising `KeyError`). Is there a
      default or a documented rollout, and is `AGENTS.md`'s config table and
      `docs/validators/deployment.md` updated?
- [ ] Any value hard-coded that differs per network: chain ids, addresses,
      `agg_sig_data`, launcher id, `xch`/`txch` prefixes, confirmation depths,
      relay URLs, L1Block address? Must come from config.
- [ ] EIP-712 `chainId` still read from the RPC and the verifying contract
      from config — nothing caches or overrides them.
- [ ] Defaults that are safe on testnet but not mainnet (e.g. lower
      `sign_min_height`, `control_relay_quorum`, timeouts)?

### 4.7 Cross-repo compatibility

- [ ] `watcher/watchers/cli_policy.py` imports `evaluate_chia_message_policy`,
      `evaluate_evm_message_policy`, `load_block_spends`
      (`commands.policy_runtime`) and `BridgeRoutes`, `PolicyResult`
      (`commands.spend_policy`), and calls `BridgeRoutes.from_config` with
      `portal_launcher_id`, `portal_address`, `erc20_bridge_address`,
      `millieth_address`, `portal_impl_codehash`. Names, keyword arguments
      (`verify_balance_diff`, `web3_for_chain`, `evm_block_number`, …), return
      shape and import-time behaviour (the watcher has no cli `config.json`;
      importing must not require one or the control config) all preserved?
- [ ] `warp-ui/src/app/bridge/drivers/{portal,erc20bridge,catbridge}.tsx`
      embed the puzzle hex and re-implement the drivers and `decodeSignature`.
      If hex, curry layout, solution layout or the signature format changed,
      is there a matching UI change?
- [ ] `attestations-api/main.py` copies `get_attestation_message` from
      `commands/rekey.py` verbatim; the string must stay byte-identical.
- [ ] `commands/ffs.py` relies on the watcher API `/messages?source_chain=&nonce=`
      response shape.
- [ ] `commands/monitoring.py` ping URL shape (`?status=up&ping=&msg=<height>`)
      matches the `monitoring` repo's scripts.
- [ ] New contract address / wrapped CAT → `docs/developers/contract-addresses.md`.

### 4.8 Backwards compatibility of validator state

- [ ] `commands/models.py` changed? There are no migrations
      (`Base.metadata.create_all` only creates missing tables). Existing
      `data.db` files keep the old columns. Is there an upgrade path that does
      not involve resyncing from `min_height` or hand-editing SQLite?
- [ ] Can a validator on the new code and one on the old code both keep
      signing the same messages with the same bytes during a staggered rollout?
      Threshold signing needs a majority to agree at all times.
- [ ] `stops` file format (`{event_id: {author, content, created_at}}`) and
      `messages.txt` append behaviour preserved?
- [ ] CLI command/option names used in `docs/validators/*` unchanged, or docs
      updated.

### 4.9 Tests

- [ ] Every new or changed policy/control branch has a pytest case, including
      the adversarial neighbour (wrong tail, wrong destination, wrong amount/tip,
      replayed nonce, spoofed source, future-dated note, malformed file).
- [ ] Contract changes keep `npx hardhat coverage` at 100% for `contracts/`
      (CI gate in `.github/workflows/tests.yml`).
- [ ] Tests do not hit real networks or relays and contain no real keys.
      Fakes are injected the way existing tests do it.
- [ ] No test weakened, skipped or deleted to get green; no new
      `pytest.skip` that hides a missing-artifact situation in CI.
- [ ] Time-dependent logic (`BYPASS_UNTIL`, `CLOCK_SKEW_SECONDS`, backoff)
      tested with injected clocks, not wall time.

### 4.10 Build, CI, deploy

- [ ] New top-level file/dir needed at runtime? The `Dockerfile` copies an
      explicit list; add it there. New runtime file in cwd? Document the bind
      mount in `README.md` (as done for `stops`).
- [ ] `requirements.txt` / `chia-dev-tools==1.2.5` / `package-lock.json`
      changes: justified, pinned, and checked for effect on (a) signature
      libraries (`web3`, `eth-account`, `chia_rs`, `nostr-sdk`), (b) compiled
      contract bytes (`hardhat`, solc, `@openzeppelin/*`), (c) puzzle compiler
      output (`clvm-tools-rs`)? Flag any unpinned new dependency.
- [ ] Workflow changes: `build.yml` pushes `ghcr.io/warpdotgreen/cli:master`
      on every push to `master`, which is the tag validators run. Anything that
      changes tags, triggers, permissions, or pushes from fork PRs is high
      severity. No secrets echoed.
- [ ] Is this safe to ship to all validators the moment it merges? If it needs
      coordination (config change, simultaneous upgrade, portal upgrade), the
      PR description must say so.

### 4.11 Docs and agent guidance

- [ ] `AGENTS.md` updated if the change alters commands, architecture, config
      keys, invariants or cross-repo contracts listed there.
- [ ] This skill's checklist updated if a new invariant or consumer appeared.
- [ ] `README.md`, `SECURITY.md` (known issues/scope), and the `docs` repo
      (`validators/deployment.md`, `rekeying.md`, `attestations.md`) still true.

## 5. Output format

Write the report in exactly this shape.

```
## Review: <branch> vs master (<base sha>..<head sha>)

**Scope:** <A/B/C/D classes touched, one line on what the change does>
**Checks run:** <command — result> (one per line; say "not run: <why>" where applicable)
**Verdict:** BLOCK | CHANGES REQUESTED | APPROVE WITH NITS | APPROVE

### Findings
1. [CRITICAL] path/to/file.py:123 — <what is wrong>
   Why it matters: <concrete failure: who loses what, or what stops working>
   Fix: <specific change>
2. [HIGH] …
3. [MEDIUM] …
4. [LOW] …
5. [NIT] …

### Checklist
- 4.1 Frozen on-chain bytes: <finding #s | "considered, N/A — no changes under puzzles/, include/, contracts/, drivers/ or compiler/OZ versions" | "considered, OK — <evidence>">
- 4.2 Signatures and message formats: …
- 4.3 Spend policy and fail-closed behaviour: …
- 4.4 Input validation, error handling, retries: …
- 4.5 Keys, secrets, operator safety: …
- 4.6 Config, mainnet vs testnet: …
- 4.7 Cross-repo compatibility: …
- 4.8 Backwards compatibility of validator state: …
- 4.9 Tests: …
- 4.10 Build, CI, deploy: …
- 4.11 Docs and agent guidance: …

### Rollout notes
<config changes operators must make, ordering constraints, sibling-repo PRs needed — or "none">
```

Severity:

- **CRITICAL** — can cause signing of an invalid message, loss/theft/minting of
  funds, key exposure, a fail-open control gate, or a silent change to deployed
  bytes or signature formats.
- **HIGH** — can halt signing network-wide, permanently reject valid transfers,
  break the watcher/UI contract, break the published image, or strand validator
  state.
- **MEDIUM** — incorrect behaviour with a workaround, missing test for a
  changed policy branch, missing rollout/doc for a config change.
- **LOW** — robustness, logging, minor error handling.
- **NIT** — style and naming.

Rules for findings: every finding cites `file:line` on the new side of the
diff and states the concrete consequence. No finding without having read the
surrounding code. If a claim depends on something you could not verify (a
sibling repo not checked out, a test you could not run), mark it
"unverified" rather than dropping it or asserting it. Every one of the eleven
checklist lines must appear, with either finding numbers, "considered, OK" plus
evidence, or "considered, N/A" plus the reason.
