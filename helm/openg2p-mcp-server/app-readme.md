# OpenG2P MCP Server

Serves the OpenG2P wiki to partners' AI tools (Claude, Claude Code, Cursor, VS Code, ChatGPT…) over the Model Context Protocol: wiki search and reading, implementation playbooks, and guided workflows (requirements analysis, registry customisation, training).

- **Login:** partners sign in with Keycloak (realm `openg2p-partners`, client role `openg2p-mcp` → `partner`, user attribute `tenant`). The realm, client, role and token mappers are created by keycloak-init.
- **Wiki:** delivered as a separate content image (`openg2p/g2p-wiki-content`), copied in at pod start. Pin a dated tag, or use `develop` with auto-refresh.
- **Data:** call logs, gap reports and feedback are kept on a persistent volume.
