# Security

To report any vulnerabilities, please contact us using [this info](https://docs.warp.green/users/contact-us):
 * Email: `y@kuhi.to`
 * Keybase: [yakuhito_chia](https://keybase.io/yakuhito_chia)
 * Twitter: [yakuh1t0](https://twitter.com/yakuh1t0)

### Prize Pot

A public prize pot is kept at `xch1z7858gvuwpm9tsqdevaf9nemvmragszhv76tpe3v7q9awhl8uyaqc47p9q` ([SpaceScan](https://www.spacescan.io/address/xch1z7858gvuwpm9tsqdevaf9nemvmragszhv76tpe3v7q9awhl8uyaqc47p9q); [XCHScan](https://xchscan.com/address/xch1z7858gvuwpm9tsqdevaf9nemvmragszhv76tpe3v7q9awhl8uyaqc47p9q)). We reserve the right to decide whether a vulnerability report should be awarded or not, as well as the exact amount to be awarded on a case-by-case basis.

Generally, we will award critical issues that would break the protocol or the bridge apps contained in this repository. For example, it's likely that a vulnerability that allows someone to unlock (unwrap) more XCH than they are supposed to will receive a bounty. Likewise, an issue that allows a message to be relayed twice will also (most probably) be awarded.

Scope:
 * Chialisp in this repository (for the cross-chain messaging protocol, as well as for the two bridges)
 * Validator code
 * Solidity code (only after 1st audit is announced and finished)

### Known Issues

We're aware of the issues below, and have taken procedural steps to go around them. Please do not report the issues below unless you found a working bypass around the stated procedure.
 * Permissionless initialization of various contracts: To make contract address predictable, contract deployment was split into the actual deployment and an intialization, the latter of which is permissionless. We do both steps in a single batch (and transaction). We also verify manually that all initialized values match what we expect after the initialization has taken place.
 * Ignored/Duplicate Signatures: The portal code allows duplicate signatures in the list of m signatures needed for a relay. We allow this because a uniqueness check would bring unnecessary on-chain cost for no benefit. Our deployment uses unique keys, and the set cannot be updated without a majority of validators verifying the new set of keys (and signing it). Additionally, a recursive function skips over the last signature and ignores it. Without a fix, this would mean the last validator's signature cannot be used to relay messages, turning an m-of-n into an (m-1)-of-n multisig. We've discovered this issue shortly before launch and have since kept the last validator as the empty/null BLS key `c0...00` for mainnet. 