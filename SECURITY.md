# Security

Patio runs on testnets only. The coins it uses have no value.

**Found something that could lose a deposit, or let someone speak as another broadcaster?** Please do not open a public issue. Write a private report from this repository's [Security tab](https://github.com/victxx/patio/security/advisories/new). Say what you did, what happened and on which network.

It covers this repository, [patio.fm](https://patio.fm) and the emergency page at [patiofm.eth.limo](https://patiofm.eth.limo). `ethdenver-2024/` is kept as it was and is not maintained.

## Known limits

These are how Patio works, not bugs:

- **Signed packets never expire.** Never send money to a finished broadcast's address.
- **Nothing is private.** Anyone can read, save and republish a broadcast while it is live, and put it on the chain for good.
- **An unlisted link is not a lock.** Whoever has it can listen.
- **A node can refuse or lose packets.** A broadcast is only as reachable as the node it uses.
