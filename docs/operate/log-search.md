<!--
Licensed to the Apache Software Foundation (ASF) under one or more
contributor license agreements.  See the NOTICE file distributed with
this work for additional information regarding copyright ownership.
The ASF licenses this file to You under the Apache License, Version 2.0
(the "License"); you may not use this file except in compliance with
the License.  You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
-->

# 日志检索（Log search）

在相应监控层打开原生 **日志（Logs）**，默认查询 OAP 日志。同时具有全局 `logs:read` 和显式 `external-logs:read` 的用户可选 **Elasticsearch**，搜索一个已配置的数据源，并用日志里的 `traceId` 查找 OAP 中的 Trace。Elasticsearch 查询只使用所选数据源，不继承该监控层的服务筛选；未配置或连接失败时，可切回 OAP。两种来源都不会采集或写入日志。

## 配置日志数据源

先由部署方通过 [`HORIZON_LOG_SOURCES_ALLOWED_BASE_URLS`](../setup/files.md) 批准 Elasticsearch 地址，再用有权限的账号打开 **管理 → Log sources**（`/admin/log-sources`），点击 **Add**，填写并保存：

| 设置 | 填写方式 |
|---|---|
| 名称和地址 | 填写便于识别的名称，以及从 Horizon 运行环境可达的 Elasticsearch HTTP(S) 基础地址。不要在 URL 中填写凭据、查询参数或片段；容器内的 `127.0.0.1` 指向容器自身。 |
| 索引模式 | 填写具体索引或受限模式，例如 `app-logs-*`。为查询账号只授予所需索引的只读权限。 |
| 时间字段 | 默认为 `@timestamp`，应映射为 Elasticsearch 日期字段。 |
| 认证与 TLS | 按部署选择无认证、Basic 或 API key。Basic 和 API key 必须使用启用证书校验的 HTTPS；只在隔离的无认证测试环境使用 HTTP。 |
| Trace ID / 消息字段 | 按优先顺序填写字段名。默认 Trace ID 字段为 `traceId`、`trace_id`，消息字段为 `message`、`msg`、`content`。 |
| 查询限制 | 可配置默认时间窗口和每页最大行数。 |

保存后点击 **Test** 检查索引能否读取。集群健康权限不是查询所必需；缺少时只显示索引抽检结果。凭据不会回显；基础地址、认证方式、用户名和 TLS 设置均未变时，留空沿用原凭据。若页面只读，请检查当前角色权限及部署是否配置了 [`HORIZON_LOG_SOURCES_FILE`](../setup/files.md)。

## 执行查询

选择数据源、时间窗口和排序后点击 **Search**。时间窗口最长 7 天，与全局时间选择器独立。查询框留空时按时间窗口检索。查询框支持 SLS 的常用表达式子集，不支持完整 SLS 或 SQL 管道。

| 写法 | 示例 |
|---|---|
| 全文或短语 | `timeout`、`"connection reset"` |
| 按字段筛选 | `level:ERROR` |
| 通配符 | `service:order-*`；不支持前导 `*` |
| 字段正则 | `message:/timeout\|reset/`；不支持以前导 `*` 或 `.*` 开头的表达式 |
| 组合条件 | `level:ERROR AND (timeout OR reset) AND NOT health`；相邻条件也可省略 `AND` |

语法错误会标出问题所在位置。字段正则匹配 Elasticsearch 的索引词项，不是对原始正文任意匹配子串。查不到预期内容时先核对字段映射和分词，再收紧时间范围。

结果表显示当前页日志，**Fields on this page** 只统计已加载的当前页，不代表索引字段清单。翻页沿用最近一次提交的条件和时间范围。支持 PIT 的 Elasticsearch 使用同一个检索快照续页；快照最多保留两分钟，过期后请重新检索。旧版不支持 PIT 时，页面会提示退回偏移分页，最多 50 页且不超过 10,000 条；期间写入或删除可能导致跨页重复或遗漏。看到截断或部分结果提示时，请缩短时间窗口或收紧条件，不要将显示的总数视为准确值。

- **统计**展示选定窗口内的日志计数及支持聚合的字段分布；关注其他分桶和计数误差提示。**模式**从有限日志样本归纳相似消息，不代表全部匹配日志。
- **日志上下文**按同一索引、相同的 Trace ID 或其他精确字段值读取时间邻近的日志，不表示原文件中的相邻行，也不证明存在调用关系。
- **保存查询**保存个人查询条件，不保存日志或分页快照。**打开指标**带入查询时间窗，服务与指标仍需在指标页选择。具有规则写权限的用户可用 SLS 查询[预填规则草稿](log-rules.md)，不会自动保存或发布。

## 关联 Trace

在结果上点击 **Link traces**。系统按当前页最多 50 个不同的 Trace ID 查询同一 Horizon 配置的 OAP，并按 MQ、数据库、RPC、HTTP 分组展示找到的调用。页面将没有可用 ID 的日志行，与 OAP 未找到、读取失败、超过上限未查询的不同 Trace ID 分开统计。关联按 ID 使用 OAP 的默认存储阶段（BanyanDB 的热/温数据），不跟随全局 Cold 开关。找不到时，请核对环境、链路保留期限和存储阶段；也可在原生 Trace 页选择对应的存储阶段查询。

### 从日志发起诊断

启用诊断任务后，在有权限的日志行可选择 **仅分析日志**；有可用 Trace ID 和全局 Trace 读取权限时，也可同时分析日志与原生 Trace。在 **运维 → 诊断任务** 查看结果。纯日志模式不会读取 Trace；联合模式按确切 ID 关联，不把一条日志归因于某一 Span。日志提到超时、失败或回滚，不表示这些操作已被链路或数据库证据证实。

### AI Assistant 与 MCP

可在 AI Assistant 或 MCP 中选择已授权的 Elasticsearch 来源做只读调查。两处使用同一批工具，可检索脱敏日志信号、统计时间分布，或用相同纯文本条件对比两个等长、不重叠的窗口。窗口对比输出两侧计数和差值；查询失败或无有效索引不作为零值，也不能仅凭变化确认根因。

### 调查任务

在 **运维 → 诊断任务** 点击 **新建调查**，只需选择来源、时间窗口并描述一次问题：

- **来源**：**OAP 日志**（默认）或已配置的 **Elasticsearch 数据源**。Elasticsearch 需要先按上文配置数据源。
- **时间窗口**：最长 7 天。
- **OAP 日志**：最多 10 个关键词（以逗号分隔）和最多 10 个标签（每行一个 `key=value`，标签键只能包含字母、数字及 `_`、`.`、`-`、`@`）。两者都留空时读取窗口内的全部日志。
- **Elasticsearch**：查询语法与上文相同——全文、`field:value`、`AND / OR / NOT` 和 `field:/regex/`；留空时匹配窗口内的全部日志。
- **问题**：用一句话描述现象或想查清的内容，最多 500 个字符。

提交后，调查在所选窗口内执行只读查询，并依据已收集的证据自行决定下一次查询：按 Trace ID、同一实例的邻近日志、问题中的症状关键词或替代关键词继续检索。一次调查最多执行 4 次查询、调用模型 3 次，总时长不超过 30 秒。步骤之间不再请求确认，也不会扩大时间窗口；不需要事先提供 Trace ID。

报告逐步列出每次查询的条件、状态（完整、部分或不可用）、命中数量和时间范围，以及每条证据的定位信息——OAP 日志为服务、实例与 Trace ID，Elasticsearch 日志为索引与文档 ID。报告同时说明调查为何停止（模型认为没有更多有用的查询、查询或调用预算耗尽、超时、日志来源不可用等）。报告不保存日志正文，也不给出根因结论；缺少证据不代表问题不存在，可按定位信息回到原始记录核验。

已批准的模型只收到候选步骤编号、白名单症状类别及每轮的证据覆盖与计数，不接收问题原文、日志正文、服务名、Trace ID 或查询参数。报告标出由模型选择的步骤。没有批准、模型被撤销或不可用时，按本地规则继续调查并保留已收集的证据。启用模型辅助前，需按[诊断配置](../setup/horizon-yaml.md#trace-diagnosis)配置并批准诊断调用。

在 **诊断报告** 中可以实时查看已完成的查询和证据，连接恢复后继续读取最近进度。拥有任务写权限的发起者可取消排队或运行中的任务；取消只停止后续调查，不撤回已经发出的查询。取消、异常中断或重启后，最后保存的步骤可查看七天；Horizon 不会以重启前的会话自动继续未完成的查询。已经生成的完整报告不受进度保留期影响。

## 权限与排障

- Elasticsearch 检索需要不带 layer 或 group 限定的 `logs:read`，且角色须显式授予 `external-logs:read`。已授权用户可以查询同一部署的所有已配置数据源，请按隔离边界分别部署。关联及打开 Trace 还需要不带限定的 `traces:read`。
- 发起调查需要 `diagnosis-task:write` 和全局 `logs:read`；OAP 来源还需全局 `cluster:read`，Elasticsearch 来源还需显式 `external-logs:read`。没有相应读取权限时不能创建或继续读取该来源的调查结果。
- 查看数据源需要 `log-source:read`；新增、修改、测试或移除另需 `log-source:write`。普通通配符不包含这些管理权限，详见 [RBAC](../access-control/rbac.md)。
- 连接失败时，检查部署名单及 Horizon 到 Elasticsearch 的网络、证书、认证和索引权限。服务返回重定向时，请将最终地址加入名单并填写到数据源。能查询但没有日志时，再检查索引模式、时间字段和时间窗口。
