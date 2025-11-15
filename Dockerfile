# =========================
# 1) Build stage (TypeScript -> dist)
# =========================
FROM node:22-alpine AS builder

WORKDIR /app

# Install dependencies (with dev deps for TypeScript, Nest, etc.)
COPY package*.json ./
RUN npm ci

# Copy sources and tsconfig
COPY tsconfig*.json ./
COPY src ./src

# Build NestJS to dist/
RUN npm run build

# =========================
# 2) Runtime image (slim)
# =========================
FROM node:22-alpine AS runner

WORKDIR /app
ENV NODE_ENV=production

# Only install production deps
COPY package*.json ./
RUN npm ci --omit=dev

# Copy compiled JS from builder
COPY --from=builder /app/dist ./dist

# Your app listens on 3000 (main.ts)
EXPOSE 3000

# Use the same command as "start:prod"
CMD ["node", "dist/main.js"]
