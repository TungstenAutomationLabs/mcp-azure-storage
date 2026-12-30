# =============================================================================
# Multi-stage Dockerfile for the MCP Azure Storage server.
#
# Stage 1 ("builder") — installs ALL dependencies (including devDependencies
# like TypeScript) and compiles src/**/*.ts → dist/**/*.js.
#
# Stage 2 ("runtime") — starts from a clean Alpine image, copies only the
# compiled JavaScript and production dependencies, resulting in a smaller,
# more secure image with no compiler toolchain or dev packages.
#
# Build:   docker build -t mcp-azure-storage .
# Run:     docker run -p 3000:3000 --env-file .env mcp-azure-storage
# =============================================================================

# ---------------------------------------------------------------------------
# Stage 1: Build — compile TypeScript to JavaScript
# ---------------------------------------------------------------------------
FROM node:26-alpine AS builder
WORKDIR /app

# Copy manifests first so Docker caches the npm-install layer when only
# source files change (not dependencies).
COPY package*.json ./
RUN npm ci

# Copy TypeScript config and source, then compile.
# Also copy .cjs files (plain JS, not compiled by tsc) to dist/.
COPY tsconfig.json ./
COPY src/ ./src/
RUN npx tsc \
    && cp src/instrumentation.cjs dist/ \
    && cp src/session-attributes.cjs dist/ \
    && cp src/vault-span-filter.cjs dist/

# ---------------------------------------------------------------------------
# Stage 2: Runtime — minimal production image
# ---------------------------------------------------------------------------
FROM node:26-alpine AS production

# Create a non-root user/group for least-privilege execution.
RUN addgroup -S appgroup && adduser -S appuser -G appgroup
WORKDIR /app

# Copy compiled output from the builder stage.
COPY --from=builder /app/dist ./dist

# Install only production dependencies (no devDependencies) and clear cache
# to keep the layer small.
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Run as the non-root user. The application's files stay owned by root and
# readable by everyone, so the process cannot change its own code; the server
# writes no file of its own. A recursive chown here copied every file of
# node_modules into a new layer and took up to 30 minutes on a busy build host.
USER appuser

# Set Node.js to production mode (disables dev warnings, enables perf opts).
ENV NODE_ENV=production

# The Express server listens on this port (configurable via PORT env var).
ENV PORT=3000
EXPOSE 3000

# Start the MCP server. No shell form -- exec form avoids PID 1 signal issues.
# --require loads OTel instrumentation before any ESM code.
# When OTEL_EXPORTER_OTLP_ENDPOINT is unset the require exits immediately.
CMD ["node", "--require", "./dist/instrumentation.cjs", "dist/server.js"]
