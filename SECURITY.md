# Security

To report any vulnerabilities, please contact us using [this info](https://docs.warp.green/users/contact-us):
 * Email: `warp.green@chia.net`

### Known Issues

We're aware of the issues below, and have taken procedural steps to go around them. Please do not report the issues below unless you found a working bypass around the stated procedure.
 * Permissionless initialization of various contracts: To make contract address predictable, contract deployment was split into the actual deployment and an intialization, the latter of which is permissionless. We do both steps in a single batch (and transaction). We also verify manually that all initialized values match what we expect after the initialization has taken place.
 * Ignored/Duplicate Signatures: The portal code allows duplicate signatures in the list of m signatures needed for a relay. We allow this because a uniqueness check would bring unnecessary on-chain cost for no benefit. Our deployment uses unique keys, and the set cannot be updated without a majority of validators verifying the new set of keys (and signing it). Additionally, a recursive function skips over the last signature and ignores it. Without a fix, this would mean the last validator's signature cannot be used to relay messages, turning an m-of-n into an (m-1)-of-n multisig. We've discovered this issue shortly before launch and have since kept the last validator as the empty/null BLS key `c0...00` for mainnet.
