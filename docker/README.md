# Docker 开发环境

本项目使用Docker Compose作为主要的开发环境，支持快速启动和调试威胁检测系统。

## 快速开始

### 前置要求

- Docker Desktop 4.0+ 或 Docker Engine 20.10+
- Docker Compose v2.0+
- 至少4GB可用内存
- 至少2GB可用磁盘空间

### 启动开发环境

```bash
# 克隆项目
git clone <repository-url>
cd threat-detection-system

# 启动所有服务
docker-compose up -d

# 查看服务状态
docker-compose ps

# 查看日志
docker-compose logs -f
```

### 验证部署

```bash
# 检查服务健康状态
curl http://localhost:8080/actuator/health

# 检查Kafka主题
docker-compose exec kafka kafka-topics --bootstrap-server localhost:9092 --list

# 访问Flink Web UI
open http://localhost:8081
```

## 服务架构

```
┌─────────────────┐    ┌─────────────────┐    ┌─────────────────┐
│  Data Ingestion │ -> │     Kafka       │ -> │ Stream Processing│
│    (Spring)     │    │   (Message)     │    │    (Flink)       │
│                 │    │                 │    │                 │
│ Port: 8080      │    │ Port: 9092      │    │ Port: 8081      │
└─────────────────┘    └─────────────────┘    └─────────────────┘
         │                       │                       │
         └───────────────────────┼───────────────────────┘
                                 │
                    ┌─────────────────┐
                    │   Zookeeper     │
                    │   (Coordination)│
                    │                 │
                    │ Port: 2181     │
                    └─────────────────┘
```

## 3.1.43 数据面入口和可选 TLS

默认 `INGRESS_TLS_ENABLED=false`。原有 MQTT `1883` 和 Syslog `9080` 继续服务现场测试设备，无需入站证书。数据库、缓存、Kafka、仪表盘和微服务端口只在 Compose 网络内可达。兼容模式的采集入口应位于受信网络。

公网切换在宿主机主 `.env` 中设置 `INGRESS_TLS_ENABLED=true`。安装前准备 `EMQX_TLS_DIR`（默认 `/etc/tds-emqx/tls`）和 `SYSLOG_TLS_DIR`（默认 `/etc/tds-syslog/tls`）。各目录包含 `server.crt` 和 `server.key`。Logstash 使用无口令的 PEM PKCS#8 私钥。证书 SAN 必须匹配设备配置连接的地址，TLS 文件仅从宿主机目录只读挂载，运行 UID 1000 可读取私钥。使用标准发布包的 `sudo ./install.sh`。自动启动和自愈均从主 `.env` 选择同一覆盖层。覆盖层使用 Compose 的 `!override`，需要 Docker Compose 2.24.4 或更高版本。

开启后，Broker 对外提供 `8883`，Syslog 对外提供 `9081`。明文数据入口收敛到回环接口，MQTT TLS 由客户端校验服务器证书。认证使用 PostgreSQL bcrypt 与设备和客户绑定。设备用户名和 Client ID 均为安装序列码，只能发布精确区分大小写的 `jz/<序列码>/logs/#`。数据库管理员以 bcrypt 摘要写入 `mqtt_ingestion_credentials`。实时 ACL 与连接凭据应独立发放，设备解绑或禁用后的既有 MQTT 会话须关闭后重新校验。现有 `jz_sniff_rn` 日志客户端如未提供用户名和密码配置，继续使用测试兼容模式，待采集客户端支持密码认证后切换。远控 Mosquitto、`/etc/jz-control/control.env` 和其客户端证书保持独立。

内部采集身份 `tds-ingestion` 仅能订阅 `jz/+/logs/#` 或等价共享订阅。其凭据及 Broker 专用数据库登录口令由安装器生成并写入现有主 `.env`，升级保留。初始化和存量升级均幂等记录 `50-emqx-device-authentication.sql`。

公网切换验收覆盖 TLS 证书校验、匿名拒绝、同设备发布成功、跨设备发布及越权订阅拒绝、共享订阅接收和 Syslog TLS 握手。对独立测试设备运行 `python -m pytest tests/test_emqx_ingestion_security.py`，使用本地环境提供 `TDS_RUN_EMQX_SECURITY_TEST=1`、`TDS_MQTT_TEST_TLS_HOST`、`TDS_MQTT_TEST_SERVER_CA`、`TDS_MQTT_TEST_SERIAL`、`TDS_MQTT_TEST_PASSWORD` 与 `MQTT_INGESTION_PASSWORD`。采集监听器测试从 Docker 网络内执行，默认连接 `emqx:1884`，地址和端口由 `TDS_MQTT_TEST_PRIVATE_HOST` 和 `TDS_MQTT_TEST_PRIVATE_PORT` 覆盖。

### MQTT 入口削峰

外部 TCP、TLS、WS 和 WSS 监听器按 MQTT 连接限速。`EMQX_PUBLISH_MESSAGES_RATE` 默认 `250/s`，`EMQX_PUBLISH_BURST_TOKENS` 默认 `650`，对应约 900 个令牌的桶容量。EMQX 5.5.1 在 MQTT 路由前通过暂停超额连接的读取施加背压，QoS 1 发送的确认会随之延后。加固模式下，设备凭据和客户端 ID 绑定到同一个安装序列码。

`data-ingestion` 通过 Docker 网络内的 `tcp:collector` 监听器订阅。`EMQX_COLLECTOR_PORT` 默认 `1884`，该端口不映射到宿主机。监听器通过现有 PostgreSQL 认证查询只接受 `tds-ingestion` 服务账户。`EMQX_COLLECTOR_MAX_HEAP`、`EMQX_COLLECTOR_MAX_MAILBOX`、`EMQX_COLLECTOR_MAX_QUEUE` 和 `EMQX_COLLECTOR_MAX_INFLIGHT` 分别默认 `128MB`、`8192`、`4096` 和 `256`，仅应用于采集 Zone。采集侧按序列码限速继续生效。

## 服务详情

### Data Ingestion Service
- **技术栈**: Spring Boot 3.1+, OpenJDK 21
- **端口**: 8080
- **功能**: REST API数据采集，Kafka生产者
- **健康检查**: `http://localhost:8080/actuator/health`

### Kafka
- **版本**: 3.4+
- **端口**: 9092 (内部), 9094 (外部)
- **功能**: 消息队列，事件流处理
- **主题**: threat-events, processed-threats

### Stream Processing (Flink)
- **版本**: 1.17+
- **端口**: 8081 (JobManager Web UI)
- **组件**:
  - JobManager: 协调和调度
  - TaskManager: 执行任务
- **功能**: 实时威胁检测和聚合

### Zookeeper
- **版本**: 3.8+
- **端口**: 2181
- **功能**: Kafka集群协调

## 开发工作流

### 代码修改和重启

```bash
# 修改代码后重新构建
docker-compose build data-ingestion

# 重启服务
docker-compose up -d data-ingestion

# 查看重启日志
docker-compose logs -f data-ingestion
```

### 调试模式

```bash
# 以调试模式启动 (JDWP端口5005)
docker-compose -f docker-compose.debug.yml up -d

# 连接IDE调试器到localhost:5005
```

### 日志监控

```bash
# 查看所有服务日志
docker-compose logs -f

# 查看特定服务日志
docker-compose logs -f data-ingestion

# 实时日志过滤
docker-compose logs -f | grep "ERROR\|WARN"
```

## 数据管理

### Kafka主题管理

```bash
# 列出所有主题
docker-compose exec kafka kafka-topics --bootstrap-server localhost:9092 --list

# 创建新主题
docker-compose exec kafka kafka-topics --bootstrap-server localhost:9092 --create --topic test-topic --partitions 3 --replication-factor 1

# 查看主题详情
docker-compose exec kafka kafka-topics --bootstrap-server localhost:9092 --describe --topic threat-events
```

### 数据清理

```bash
# 停止服务
docker-compose down

# 删除所有数据卷
docker volume prune -f

# 重新启动 (数据重置)
docker-compose up -d
```

## 性能监控

### 资源使用情况

```bash
# 查看容器资源使用
docker stats

# 查看磁盘使用
docker system df

# 查看网络流量
docker network ls
docker network inspect threat-detection-system_default
```

### 应用指标

```bash
# Spring Boot Actuator指标
curl http://localhost:8080/actuator/metrics

# JVM信息
curl http://localhost:8080/actuator/info

# Flink作业状态
curl http://localhost:8081/jobs/overview
```

## 故障排除

### 常见问题

1. **端口冲突**
   ```bash
   # 检查端口占用
   netstat -tulpn | grep :8080

   # 修改docker-compose.yml中的端口映射
   ```

2. **内存不足**
   ```bash
   # 增加Docker内存分配 (Docker Desktop设置)
   # 或减少服务资源限制
   ```

3. **服务启动失败**
   ```bash
   # 查看详细日志
   docker-compose logs <service-name>

   # 检查依赖服务状态
   docker-compose ps
   ```

4. **Kafka连接问题**
   ```bash
   # 测试连接
   docker-compose exec kafka kafka-console-producer --bootstrap-server localhost:9092 --topic test

   # 检查Zookeeper状态
   docker-compose exec zookeeper zkCli.sh ls /
   ```

### 调试技巧

```bash
# 进入容器shell
docker-compose exec data-ingestion bash

# 查看容器环境变量
docker-compose exec data-ingestion env

# 检查网络连接
docker-compose exec data-ingestion ping kafka

# 查看Java进程
docker-compose exec data-ingestion jps -l
```

## 扩展开发

### 添加新服务

1. 在`docker-compose.yml`中添加服务定义
2. 配置依赖关系和网络
3. 添加健康检查
4. 更新文档

### 环境变量配置

```yaml
# 在docker-compose.yml中添加
services:
  my-service:
    environment:
      - SPRING_PROFILES_ACTIVE=development
      - LOG_LEVEL=DEBUG
```

### 卷挂载 (代码热重载)

```yaml
services:
  data-ingestion:
    volumes:
      - ./services/data-ingestion/target:/app/target
      - ./services/data-ingestion/src:/app/src
```

## CI/CD集成

### GitHub Actions 示例

```yaml
name: Docker Build and Test
on: [push]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
    - uses: actions/checkout@v3

    - name: Build and start services
      run: docker-compose up -d --build

    - name: Wait for services
      run: |
        timeout 300 bash -c 'until curl -f http://localhost:8080/actuator/health; do sleep 5; done'

    - name: Run tests
      run: docker-compose exec -T data-ingestion ./mvnw test

    - name: Stop services
      run: docker-compose down
```

## 最佳实践

1. **资源管理**: 为所有服务设置内存和CPU限制
2. **健康检查**: 配置适当的健康检查间隔
3. **日志轮转**: 避免日志文件过大
4. **网络隔离**: 使用内部网络，只暴露必要端口
5. **数据持久化**: 重要数据使用命名卷
6. **安全**: 不要在生产中使用root用户

## Current Implementation Status

- ✅ **Complete Service Orchestration**: All 7 microservices running in containers
- ✅ **Database Integration**: PostgreSQL with persistent data storage
- ✅ **Message Queue**: Kafka with Zookeeper for reliable messaging
- ✅ **Health Monitoring**: Comprehensive health checks for all services
- ✅ **Network Configuration**: Proper service discovery and communication
- ✅ **Volume Management**: Persistent volumes for data retention
- ✅ **Resource Management**: Configured memory and CPU limits
- ✅ **Development Workflow**: Hot reload and debugging support

## 3.1.44 查询优化与 Web 传输

安装器在启动业务服务前执行 `51-monthly-event-partitions.sql` 与 `52-overview-rollups.sql`。迁移期间暂停写入，请为新旧数据、索引和 WAL 预留磁盘空间。51 号迁移在事务内复制并核对行数及 ID 总和，保留普通视图、序列和非唯一索引。52 号迁移回填每小时、每日和端口/协议汇总，并通过脏日期队列刷新。每个脚本各自提交并记录到迁移账本，重跑时已提交的迁移跳过。

- `OVERVIEW_CACHE_TTL_SECONDS` 默认 20，范围 15–30 秒。总览 Redis 缓存按客户或租户隔离。删除后的失效在事务提交后生效。
- `OVERVIEW_QUERY_WORKERS` 默认 4，`OVERVIEW_QUERY_QUEUE_CAPACITY` 默认 96。提高并发前须核对评估服务的数据库连接池和其他查询的连接需求。
- `OVERVIEW_ROLLUP_DELAY_MS` 默认 5000，`OVERVIEW_ROLLUP_BATCH_SIZE` 默认 16。端口与协议汇总可滞后至脏日期处理完成。
- `DATA_RETENTION_ENABLED` 默认开启，`DATA_RETENTION_DAYS` 默认 90。迁移提交后的前 24 小时仅准备分区。之后按 UTC 月份清理整月均越过界限的分区，溢出分区由管理员核查。需保留更长历史时，在升级前设置保留期限。
- `EVENT_PAGE_COUNT_LIMIT` 默认 10000。超过上限时，设备日志与过滤后的评估列表返回可继续翻页的计数下界。分组列表从同一次分组查询得出准确组数。
- `RATE_LIMIT_USER_BURST_BONUS` 默认 100，叠加在既有登录桶容量上。补充速率与匿名桶继续使用原值。
- `VITE_ASSET_BASE_URL` 默认 `/`，可在镜像构建时指定带结尾斜杠的 CDN 地址。CDN 需发布同版带哈希资源，并允许 Web 来源加载跨域模块。API 继续通过 Web 同源反代。
- `FRONTEND_HTTPS_ENABLED=true` 加载独立 Web TLS 覆盖层。配置 `FRONTEND_HTTPS_PORT` 和 `FRONTEND_HTTPS_CERT_DIR`，后者默认 `/etc/tds-web/tls`，存放 `server.crt` 和 `server.key`。证书目录以只读方式挂载，私钥由宿主机维护。
