FROM node:22-slim

RUN apt-get update && apt-get install -y \
    git \
    curl \
    ca-certificates \
    xdg-utils \
    procps \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y gh \
    && rm -rf /var/lib/apt/lists/*

RUN npm install -g @google/gemini-cli @google/jules

# Build our Jules MCP server
COPY jules-mcp/ /jules-mcp/
WORKDIR /jules-mcp
RUN npm install && npm run build

# Auth state persisted via volume mounts at runtime
VOLUME ["/root/.gemini", "/root/.config"]

WORKDIR /workspace

CMD ["/bin/bash"]
