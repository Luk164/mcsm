<template>
  <div class="space-y-3 rounded-lg ring-1 ring-default p-4">
    <h3 class="font-semibold">Optional server-files ZIP</h3>
    <p class="text-sm text-muted">
      Upload a trusted server package (up to 2 GiB; 4 GiB extracted). Mods and
      KubeJS scripts run as server code. Choose the Minecraft, loader and Java
      versions required by the package.
    </p>
    <input type="file" accept=".zip,application/zip" @change="upload" />
    <UButton v-if="status !== 'idle'" size="xs" color="neutral" @click="clear">
      Remove package
    </UButton>
    <p v-if="progress !== null" class="text-sm">
      Uploading: {{ progress }}%. Validating large archives may take longer.
    </p>
    <p v-if="error" class="text-sm text-error">{{ error }}</p>
    <template v-if="model">
      <p class="text-sm">
        {{ model.files }} files inspected and ready to import.
      </p>
      <p v-if="model.modFiles === 0" class="text-sm text-warning">
        No mod JARs were found. If this package requires mods from a matching
        client installation, add the server-compatible mods to the ZIP before
        importing; MCSM does not run cleanup scripts.
      </p>
      <p class="text-sm text-warning">
        Package launch/install scripts and JVM arguments are not executed or
        applied. Packages requiring them may need additional setup.
      </p>
      <details v-for="script in model.scripts" :key="script.path">
        <summary class="cursor-pointer font-mono text-sm">
          {{ script.path }}
        </summary>
        <pre class="max-h-64 overflow-auto whitespace-pre-wrap text-xs">{{
          script.content
        }}</pre>
        <p v-if="script.truncated" class="text-xs">
          Preview truncated at 64 KiB.
        </p>
      </details>
      <p v-if="!model.scripts.length" class="text-sm text-muted">
        No launch scripts or user JVM arguments detected.
      </p>
      <!-- Future work: consent, lifecycle, isolation, and persistence for script execution. -->
      <div v-if="model.scripts.length" class="flex flex-wrap gap-2">
        <UButton disabled size="xs" color="neutral"
          >Run once (not available)</UButton
        >
        <UButton disabled size="xs" color="neutral"
          >Run every launch (not available)</UButton
        >
        <UButton disabled size="xs" color="neutral"
          >Use as startup script (not available)</UButton
        >
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
type PackageResult = {
  token: string;
  files: number;
  modFiles: number;
  scripts: { path: string; content: string; truncated: boolean }[];
};

const model = defineModel<PackageResult | null>({ required: true });
const status = defineModel<"idle" | "uploading" | "ready" | "error">("status", {
  required: true,
});
const progress = ref<number | null>(null);
const error = ref("");
let request: XMLHttpRequest | null = null;

function discard() {
  if (model.value)
    void $fetch(`/api/admin/server-package/${model.value.token}`, {
      method: "DELETE",
    }).catch((failure) =>
      console.error("Could not discard staged package", failure)
    );
  model.value = null;
}

function clear() {
  const previous = request;
  request = null;
  previous?.abort();
  discard();
  status.value = "idle";
  progress.value = null;
  error.value = "";
}

function upload(event: Event) {
  clear();
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  if (file.size > 2 * 1024 ** 3) {
    error.value = "ZIP exceeds 2 GiB.";
    status.value = "error";
    return;
  }
  const xhr = new XMLHttpRequest();
  request = xhr;
  status.value = "uploading";
  progress.value = 0;
  xhr.open("POST", "/api/admin/server-package");
  xhr.setRequestHeader("Content-Type", "application/zip");
  xhr.upload.onprogress = (e) => {
    if (e.lengthComputable)
      progress.value = Math.round((e.loaded / e.total) * 100);
  };
  xhr.onload = () => {
    if (request !== xhr) return;
    request = null;
    progress.value = null;
    try {
      const body = JSON.parse(xhr.responseText);
      if (xhr.status < 200 || xhr.status >= 300) {
        error.value =
          body.statusMessage || body.message || "Package upload failed.";
        status.value = "error";
        return;
      }
      model.value = body as PackageResult;
      status.value = "ready";
    } catch {
      error.value = "Invalid response from the server.";
      status.value = "error";
    }
  };
  xhr.onerror = () => {
    if (request !== xhr) return;
    request = null;
    progress.value = null;
    error.value = "Package upload failed.";
    status.value = "error";
  };
  xhr.send(file);
}

onBeforeUnmount(clear);
</script>
