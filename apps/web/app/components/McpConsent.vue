<script setup lang="ts">
const props = defineProps<{
  flow: string;
  account: { id: string; email: string };
}>();
const ready = ref(false),
  canWrite = ref(false),
  writable = ref(false),
  busy = ref(false),
  error = ref("");
const emit = defineEmits<{ close: [] }>();
async function decide(decision?: "allow" | "deny") {
  if (busy.value) return;
  busy.value = true;
  try {
    if (window.top !== window.self) throw Error();
    const result = await $fetch<{ writable?: boolean; redirect?: string }>(
      "/api/v1/mcp/oauth/consent",
      {
        method: "POST",
        body: {
          id: props.flow,
          userId: props.account.id,
          decision,
          writable: writable.value,
        },
      },
    );
    if (result.redirect) {
      sessionStorage.removeItem("orvyn.mcp");
      window.location.replace(result.redirect);
      return;
    }
    canWrite.value = result.writable === true;
    ready.value = true;
  } catch {
    error.value =
      "This request is unavailable or has expired. Restart the connection from ChatGPT.";
  } finally {
    busy.value = false;
  }
}
onMounted(() => decide());
function close() {
  if (busy.value) return;
  if (error.value) {
    emit("close");
    return;
  }
  void decide("deny");
}
</script>
<template>
  <UiDialog
    open
    title="Connect ChatGPT to Orvyn?"
    :error="error"
    @close="close"
  >
    <p v-if="!ready && !error" role="status">Checking the request…</p>
    <template v-if="ready && !error">
      <p>
        Signed in as <strong>{{ account.email }}</strong>
      </p>
      <p>
        ChatGPT will be able to search and read all spaces, pages, databases and
        records you can access. Only continue if you started this connection in
        ChatGPT.
      </p>
      <label v-if="canWrite"
        ><input type="checkbox" v-model="writable" :disabled="busy" /> Also
        allow creating and editing pages, databases and records</label
      >
      <p>
        Access expires after 30 days. Revoke it anytime in Account &amp;
        security → MCP integrations.
      </p>
    </template>
    <div class="consent-actions">
      <button :disabled="busy" @click="close">
        {{ error ? "Close" : "Deny" }}
      </button>
      <button
        v-if="ready && !error"
        class="primary"
        :disabled="busy"
        @click="decide('allow')"
      >
        {{ writable ? "Allow read and write" : "Allow read only" }}
      </button>
    </div>
  </UiDialog>
</template>
<style scoped>
.consent-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.75rem;
  margin-top: 1.5rem;
}
p {
  line-height: 1.5;
  overflow-wrap: anywhere;
}
</style>
