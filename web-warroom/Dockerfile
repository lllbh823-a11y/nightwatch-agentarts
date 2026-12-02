FROM node:24.15.0-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
ARG VITE_API_BASE_URL=""
ARG VITE_MOCK_MODE=false
ARG VITE_WARROOM_API_TOKEN=""
ENV VITE_API_BASE_URL=${VITE_API_BASE_URL} VITE_MOCK_MODE=${VITE_MOCK_MODE} VITE_WARROOM_API_TOKEN=${VITE_WARROOM_API_TOKEN}
RUN npm run build

FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1/index.html || exit 1
