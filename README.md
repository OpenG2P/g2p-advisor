# G2P Advisor

A hosted, login-based web app that walks an implementer through deploying OpenG2P. Collects requirements through guided conversation, generates a working baseline of customised code in a local sandbox, and hands the artefacts off to the implementer when they're satisfied.

**Documentation lives in Gitbook** — see [docs.openg2p.org → Tools → G2P Advisor](https://docs.openg2p.org/tools/g2p-advisor/) (or the source markdown under [`openg2p-documentation/tools/g2p-advisor/`](https://github.com/openg2p/openg2p-documentation/tree/develop/tools/g2p-advisor)). The Gitbook covers:

* [Concept](https://docs.openg2p.org/tools/g2p-advisor/concept) — design philosophy and key decisions.
* [Design](https://docs.openg2p.org/tools/g2p-advisor/design) — architecture, tech stack, repo relationships, prompt layering.
* [Modes](https://docs.openg2p.org/tools/g2p-advisor/modes) — Chat vs. Project mode behaviour.
* [Phases](https://docs.openg2p.org/tools/g2p-advisor/phases) — Phase 1 (Requirements) and Phase 2 (Build) walkthroughs.
* [Running](https://docs.openg2p.org/tools/g2p-advisor/running) — prerequisites, env vars, first-time setup.
* [Scripts](https://docs.openg2p.org/tools/g2p-advisor/scripts) — `npm run migrate / seed:phase2 / cleanup:phase2`.
* [Roadmap](https://docs.openg2p.org/tools/g2p-advisor/roadmap) — what's deferred, known issues, in-progress work.

## Quick start

```bash
cp .env.example .env       # set DATABASE_URL + at least one LLM provider API key
npm install
npm run db:up
npm run migrate
npm run dev                # http://localhost:3000
```

See the [Running](https://docs.openg2p.org/tools/g2p-advisor/running) page for the full env-var reference and the additional setup needed for Phase 2 builds (GitLab token, Docker daemon, etc.).

## Related repos

* [g2p-wiki](https://github.com/openg2p/g2p-wiki) — the knowledge base the Advisor reads at runtime.
* [openg2p-documentation](https://github.com/openg2p/openg2p-documentation) — the Gitbook source, including the Registry implementation playbook the Advisor walks an implementer through.
