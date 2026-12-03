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
<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';

const props = defineProps<{ mode: 'vm' | 'docker' }>();
const { t } = useI18n();

const VM_SCRIPT = [
  '#!/bin/sh',
  'set -eu',
  ': "${SKYWALKING_AGENT_DIR:?请设置已校验的 Agent 安装目录}"',
  ': "${SW_AGENT_NAME:?请设置服务名}"',
  ': "${SW_AGENT_COLLECTOR_BACKEND_SERVICES:?请设置可达的 OAP gRPC 地址}"',
  ': "${1:?请传入原 Java 启动参数，例如 -jar /path/to/application.jar}"',
  'case "$SKYWALKING_AGENT_DIR" in',
  '  /*) ;;',
  '  *) printf "%s\\n" "SKYWALKING_AGENT_DIR 必须是绝对路径" >&2; exit 1 ;;',
  'esac',
  'agent_jar="$SKYWALKING_AGENT_DIR/skywalking-agent.jar"',
  'if [ ! -f "$agent_jar" ] || [ ! -r "$agent_jar" ]; then',
  '  printf "%s\\n" "无法读取 Agent JAR: $agent_jar" >&2',
  '  exit 1',
  'fi',
  'duplicate_agent() { printf "%s\\n" "检测到已有 SkyWalking Java Agent，请先移除重复的 -javaagent" >&2; exit 1; }',
  'case "${JAVA_TOOL_OPTIONS-} ${JDK_JAVA_OPTIONS-} ${_JAVA_OPTIONS-}" in',
  '  *-javaagent:*skywalking-agent.jar*) duplicate_agent ;;',
  'esac',
  'for arg do',
  '  case "$arg" in -javaagent:*skywalking-agent.jar*) duplicate_agent ;; esac',
  'done',
  'export SW_AGENT_NAME SW_AGENT_COLLECTOR_BACKEND_SERVICES',
  'export SW_LOGGING_OUTPUT="${SW_LOGGING_OUTPUT:-CONSOLE}"',
  'exec java "-javaagent:$agent_jar" "$@"',
  '',
].join('\n');

const DOCKER_COMPOSE = [
  'services:',
  '  app:',
  '    environment:',
  '      JAVA_TOOL_OPTIONS: "-javaagent:/skywalking/agent/current/skywalking-agent.jar"',
  '      SW_AGENT_NAME: "${SW_AGENT_NAME:?请设置服务名}"',
  '      SW_AGENT_COLLECTOR_BACKEND_SERVICES: "${SW_AGENT_COLLECTOR_BACKEND_SERVICES:?请设置可达的 OAP gRPC 地址}"',
  '      SW_LOGGING_OUTPUT: CONSOLE',
  '    volumes:',
  '      - type: bind',
  '        source: "${SKYWALKING_AGENT_MOUNT:?请设置容器独占的宿主机 Agent 绝对路径}"',
  '        target: /skywalking/agent',
  '        read_only: true',
  '        bind:',
  '          create_host_path: false',
  '',
].join('\n');

const FILES = {
  vm: { filename: 'start-with-skywalking.sh', text: VM_SCRIPT, label: 'Download launch script' },
  docker: { filename: 'skywalking-agent.compose.yaml', text: DOCKER_COMPOSE, label: 'Download Compose override' },
};
const file = computed(() => FILES[props.mode]);

function download(): void {
  const { filename, text } = file.value;
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Safari 必须先开始保存文件，再释放对象 URL。
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
</script>

<template>
  <div class="agent-setup">
    <p>{{ t('These steps run locally. Horizon does not install the Agent or restart your application.') }}</p>
    <ol>
      <li>{{ t('Use a verified SkyWalking Java Agent distribution that matches your JDK and OAP. Keep the full distribution, not just the JAR.') }}</li>
      <template v-if="mode === 'vm'">
        <li>{{ t('Set SKYWALKING_AGENT_DIR to the absolute path of the installed Agent directory. Set SW_AGENT_NAME and SW_AGENT_COLLECTOR_BACKEND_SERVICES (an OAP gRPC host:port reachable from the VM).') }}</li>
        <li>{{ t('Run the launcher with your existing Java arguments, for example: sh ./start-with-skywalking.sh -jar /path/to/application.jar. Do not load the Agent twice.') }}</li>
      </template>
      <template v-else>
        <li>{{ t('Give this container its own absolute host directory. Place the verified distribution in releases/<version> and create a relative current symlink pointing to releases/<version>.') }}</li>
        <li>{{ t('Replace the app key with your Compose service name. Set SKYWALKING_AGENT_MOUNT to the exclusive host directory, SW_AGENT_NAME to your service name, and SW_AGENT_COLLECTOR_BACKEND_SERVICES to an OAP gRPC host:port reachable from the container.') }}</li>
        <li>{{ t('If your service already uses JAVA_TOOL_OPTIONS, do not apply this override as-is. Preserve required options in the application\'s protected configuration, not on the command line. Do not load the Agent twice.') }}</li>
        <li>{{ t('Review the merged Compose configuration with docker compose -f compose.yaml -f skywalking-agent.compose.yaml config --quiet. In a maintenance window, use the same files with up -d <service>.') }}</li>
      </template>
      <li>{{ t('After starting the application, send a test request and verify a new Trace in Horizon. A running process or container does not prove Trace reporting.') }}</li>
    </ol>
    <button type="button" class="sw-btn" @click="download">{{ t(file.label) }}</button>
    <pre :aria-label="file.filename" tabindex="0"><code>{{ file.text }}</code></pre>
  </div>
</template>

<style scoped>
.agent-setup { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; min-width: 0; justify-items: start; }
.agent-setup p, .agent-setup ol, .agent-setup pre { margin: 0; }
.agent-setup ol { display: grid; gap: 4px; padding-inline-start: 22px; max-width: 100ch; }
.agent-setup pre {
  width: 100%; box-sizing: border-box; padding: 10px; overflow: auto;
  border-radius: var(--rr-radius-md); border: 1px solid var(--sw-line-2);
  background: var(--sw-bg-0); color: var(--sw-fg-0);
}
.agent-setup code { font-family: var(--sw-mono); }
</style>
