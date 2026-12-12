<template>
  <UModal
    v-model:open="state.open"
    :title="isEdit ? 'Edit Server' : 'Create Server'"
    :description="
      isEdit
        ? 'Update your server. Saving recreates the container; the world is kept.'
        : 'Configure your new Minecraft server.'
    "
    :ui="{ content: 'max-w-3xl' }"
  >
    <template #body>
      <UStepper v-model="step" :items="steps">
        <template #type>
          <ServerStepsType
            :package-imported="packageStatus === 'uploading' || !!serverPackage"
          />
        </template>
        <template #details>
          <ServerStepsDetails />
        </template>
        <template #properties>
          <ServerStepsServerProperties />
        </template>
        <template #mods>
          <ServerStepsMods />
        </template>
        <template #review>
          <ServerStepsReview />
        </template>
      </UStepper>
      <ServerStepsPackageImport
        v-if="
          !isEdit && ['FORGE', 'NEOFORGE', 'FABRIC'].includes(form.type ?? '')
        "
        v-show="step === 0"
        v-model="serverPackage"
        v-model:status="packageStatus"
        class="mt-4"
      />
    </template>

    <template #footer>
      <div class="flex justify-between w-full">
        <UButton
          v-if="step > 0"
          color="neutral"
          variant="ghost"
          icon="i-heroicons-arrow-left-20-solid"
          @click="step--"
        >
          Back
        </UButton>
        <div v-else />

        <UButton
          v-if="step < steps.length - 1"
          trailing-icon="i-heroicons-arrow-right-20-solid"
          @click="nextStep"
        >
          Next
        </UButton>
        <div v-else class="flex items-center gap-4">
          <UCheckbox v-if="!isEdit" v-model="eulaAccepted">
            <template #label>
              I agree to the
              <ULink
                to="https://aka.ms/MinecraftEULA"
                target="_blank"
                class="text-primary underline"
              >
                Minecraft EULA
              </ULink>
            </template>
          </UCheckbox>
          <UButton
            icon="i-heroicons-rocket-launch-20-solid"
            :loading="loading"
            :disabled="
              (!isEdit && !eulaAccepted) ||
              packageStatus === 'uploading' ||
              packageStatus === 'error'
            "
            @click="submit"
          >
            {{ isEdit ? "Save Changes" : "Create Server" }}
          </UButton>
        </div>
      </div>
    </template>
  </UModal>
</template>

<script setup lang="ts">
const { state, close } = useServerModal();
const form = useCreateForm();
const toast = useToast();

const steps = [
  {
    title: "Choose Type",
    icon: "i-heroicons-server-20-solid",
    slot: "type" as const,
  },
  {
    title: "Details",
    icon: "i-heroicons-document-text-20-solid",
    slot: "details" as const,
  },
  {
    title: "Server Properties",
    icon: "i-heroicons-cog-6-tooth-20-solid",
    slot: "properties" as const,
  },
  {
    title: "Mods & Plugins",
    icon: "i-heroicons-puzzle-piece",
    slot: "mods" as const,
  },
  {
    title: "Review",
    icon: "i-heroicons-clipboard-document-check-20-solid",
    slot: "review" as const,
  },
];

const step = ref(0);
const loading = ref(false);
// Minecraft's EULA must be accepted by the user, never on their behalf.
const eulaAccepted = ref(false);
const serverPackage = ref<{
  token: string;
  files: number;
  modFiles: number;
  scripts: { path: string; content: string; truncated: boolean }[];
} | null>(null);
const packageStatus = ref<"idle" | "uploading" | "ready" | "error">("idle");

const isEdit = computed(() => state.value.mode === "edit");

// Restart at the first step every time the modal opens.
watch(
  () => state.value.open,
  (open) => {
    if (open) {
      step.value = 0;
      eulaAccepted.value = false;
      serverPackage.value = null;
      packageStatus.value = "idle";
    }
  }
);

function validatePackageVersions() {
  if (
    serverPackage.value &&
    (!["FORGE", "NEOFORGE", "FABRIC"].includes(form.value.type ?? "") ||
      !form.value.VERSION ||
      !form.value.LOADER_VERSION)
  ) {
    toast.add({
      title: "Minecraft and loader versions required",
      description:
        "Choose a supported loader and enter the package's exact versions.",
      color: "error",
    });
    step.value = 0;
    return false;
  }
  return true;
}

function nextStep() {
  if (step.value === 0 && !validatePackageVersions()) return;
  step.value++;
}

async function submit() {
  if (!validatePackageVersions()) return;
  loading.value = true;
  try {
    if (isEdit.value && state.value.serverId) {
      await $fetch(`/api/server/${state.value.serverId}`, {
        method: "PUT",
        body: form.value,
      });
    } else {
      await $fetch("/api/server/create", {
        method: "POST",
        body: {
          ...form.value,
          eula: eulaAccepted.value,
          packageToken: serverPackage.value?.token,
        },
      });
    }

    toast.add({
      title: isEdit.value ? "Server Updated" : "Server Created",
      description: isEdit.value
        ? "Your changes have been applied."
        : "Your server has been created.",
      color: "success",
    });

    close();
    await refreshNuxtData("servers");
  } catch (error) {
    toast.add({
      title: "Error",
      description:
        error instanceof Error ? error.message : "Server request failed.",
      color: "error",
    });
  } finally {
    loading.value = false;
  }
}
</script>
