# Stage 1: Build
FROM oven/bun:1-alpine AS builder
WORKDIR /app

# Install dependencies
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY . .

# Build-time environment variables
ARG CARRIERS_URL=https://res.17track.net/asset/carrier/info/apicarrier.all.json
ENV CARRIERS_URL=$CARRIERS_URL

# Download carriers data and build the application
RUN bun run build

# Stage 2: Production
FROM oven/bun:1-alpine AS runner
WORKDIR /app

# Create a non-root user
RUN addgroup --system --gid 1001 nextjs && \
    adduser --system --uid 1001 nextjs

# Copy necessary files
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static

# Holds the parcel database. Mount a volume here, or parcels are lost with the container.
RUN mkdir -p /app/data
ENV DATABASE_PATH=/app/data/tracker.db

# Set proper permissions
RUN chown -R nextjs:nextjs /app

USER nextjs

EXPOSE 3000

ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

# Runtime environment variables (set via docker run or docker-compose)
# SEVENTEENTRACK_TOKEN - required at runtime
# See .env.example for the optional ones (polling interval, ntfy)

CMD ["bun", "server.js"]