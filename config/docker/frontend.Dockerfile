FROM node:22-alpine AS build
WORKDIR /build
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
COPY src/main/resources/policy-knowledge/qingdao-household-reform-2023.md \
     src/main/resources/policy-knowledge/qingdao-household-reform-2023.graph.json \
     src/main/resources/policy-knowledge/qingdao-guide-rental-2024.md \
     src/main/resources/policy-knowledge/qingdao-guide-property-2023.md \
     src/main/resources/policy-knowledge/qingdao-guide-transfer-2024.md \
     src/main/resources/policy-knowledge/qingdao-guide-residence-2023.md \
     src/main/resources/policy-knowledge/qingdao-guide-online-application-2024.md \
     src/main/resources/policy-knowledge/qingdao-guide-online-display-2024.md \
     src/main/resources/policy-knowledge/qingdao-guide-idcard-2025.md \
     src/main/resources/policy-knowledge/qingdao-guide-lost-idcard-2026.md \
     src/main/resources/policy-knowledge/qingdao-guide-temp-idcard-2024.md \
     /src/main/resources/policy-knowledge/
ENV VITE_API_BASE_URL=/api
RUN npm run build

FROM nginx:stable-alpine
ARG NGINX_CONFIG=config/nginx/population.container.conf
ARG NGINX_LB_STRATEGY=round_robin
COPY ${NGINX_CONFIG} /etc/nginx/conf.d/default.conf
COPY config/nginx/strategies/${NGINX_LB_STRATEGY}.conf /etc/nginx/upstream/population-strategy.conf
COPY --from=build /build/dist/ /usr/share/nginx/html/
EXPOSE 80
