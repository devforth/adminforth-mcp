<template>
  <div class="af-mcp-authorize flex min-h-screen items-center justify-center bg-lightHtml p-4 dark:bg-darkHtml">
    <Spinner v-if="!framed && !authorization && !error" class="h-8 w-8" />
    <Card v-else-if="authorization && !framed" class="af-mcp-authorize-card flex w-full max-w-xl flex-col gap-5">
      <div class="flex items-center gap-3.5">
        <div class="flex h-12 w-12 shrink-0 items-center justify-center rounded-default border border-lightCardBorder bg-lightSecondary text-lightCardTitle dark:border-darkCardBorder dark:bg-darkSecondary dark:text-darkCardTitle">
          <IconPlug class="h-5 w-5" aria-hidden="true" />
        </div>
        <div class="min-w-0">
          <h2 class="text-lg font-semibold tracking-tight text-lightCardTitle dark:text-darkCardTitle">
            {{ $t('Connect {client}?', { client: authorization.clientName }) }}
          </h2>
          <p class="mt-0.5 truncate font-mono text-xs text-lightInputIconColor dark:text-darkInputIconColor">{{ authorization.clientHost }}</p>
        </div>
      </div>
      <p :class="TEXT_CLASSES">
        {{ $t('{client} asks to connect to the MCP server of {brand} and act on your behalf.', { client: authorization.clientName, brand: brandName }) }}
      </p>
      <dl class="af-mcp-authorize-facts flex justify-between gap-4 rounded-default border border-lightCardBorder px-3.5 py-2.5 text-[13px] dark:border-darkCardBorder">
        <dt :class="MUTED_CLASSES">{{ $t('Signed in as') }}</dt>
        <dd class="truncate text-lightCardTitle dark:text-darkCardTitle">{{ authorization.username }}</dd>
      </dl>
      <div
        class="af-mcp-authorize-access flex flex-col gap-1.5 rounded-default border p-4"
        :class="[
          readOnly ? 'border-lightButtonsBorder dark:border-darkButtonsBorder' : 'border-lightCardBorder dark:border-darkCardBorder',
          authorization.serverReadOnly && 'bg-lightSecondary dark:bg-darkSecondary',
        ]"
      >
        <Checkbox :modelValue="readOnly" :disabled="authorization.serverReadOnly" @update:modelValue="readOnlyChosen = $event">
          <span class="inline-flex items-center gap-1.5" :class="!authorization.serverReadOnly && 'cursor-pointer'">
            {{ $t('Read only') }}
            <IconLock v-if="authorization.serverReadOnly" class="h-3.5 w-3.5 text-lightInputIconColor dark:text-darkInputIconColor" aria-hidden="true" />
          </span>
        </Checkbox>
        <p class="ms-6 text-[13px] text-lightCardDescription dark:text-darkCardDescription">
          {{ $t('The agent sees all data you can see, but cannot create, change or delete records or run actions.') }}
        </p>
        <p class="ms-6 text-[13px]" :class="MUTED_CLASSES">
          <template v-if="authorization.serverReadOnly">{{ $t('In {brand} agents can only read data. Ask your administrator if you need more.', { brand: brandName }) }}</template>
          <template v-else>{{ $t('You can change this later in Settings › MCP.') }}</template>
        </p>
      </div>
      <div v-if="!readOnly" class="af-mcp-authorize-full-access-warning" :class="WARNING_CLASSES">
        <IconTriangleAlert class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <p>{{ $t('{client} will see and change everything you can, including deleting data and changing your security settings.', { client: authorization.clientName }) }}</p>
      </div>
      <p class="text-[13px]" :class="MUTED_CLASSES">
        {{ $t('Not you, or you did not start connecting {client}? Deny, and the agent gets no access.', { client: authorization.clientName }) }}
      </p>
      <div class="flex flex-wrap justify-end gap-2 pt-1">
        <Button variant="secondary" :disabled="resolving" @click="resolve(false)">{{ $t('Deny') }}</Button>
        <Button :loader="resolving" :disabled="resolving || !armed" @click="resolve(true)">
          {{ readOnly ? $t('Allow read-only access') : $t('Allow full access') }}
        </Button>
      </div>
    </Card>
    <DialogPanel v-else class="af-mcp-authorize-card max-w-lg" :title="$t('Cannot connect MCP client')">
      <template #icon><IconPlug /></template>
      <p v-if="framed" :class="DIALOG_TEXT_CLASSES">
        {{ $t('This page is embedded in another site. Open it in a separate browser tab to connect your MCP client.') }}
      </p>
      <p v-else :class="DIALOG_TEXT_CLASSES">{{ error }}</p>
    </DialogPanel>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { Button, Card, Checkbox, DialogPanel, Spinner } from '@/afcl';
import { IconLock, IconPlug, IconTriangleAlert } from '@iconify-prerendered/vue-lucide';
import { useCoreStore } from '@/stores/core';
import { callAdminForthApi } from '@/utils';

// Long enough to swallow the second click of a double click, too short for a reader to notice.
const ALLOW_DELAY_MS = 500;
const DIALOG_TEXT_CLASSES = 'text-sm text-lightDialogBodyText dark:text-darkDialogBodyText';
const TEXT_CLASSES = 'text-sm text-lightCardDescription dark:text-darkCardDescription';
const MUTED_CLASSES = 'text-lightInputIconColor dark:text-darkInputIconColor';
const WARNING_CLASSES = 'flex items-start gap-2 rounded-default border border-lightWarningBorder bg-lightWarningSoft p-3 text-sm text-lightWarning dark:border-darkWarningBorder dark:bg-darkWarningSoft dark:text-darkWarning';

type Authorization = {
  clientName: string;
  clientHost: string;
  username: string;
  serverReadOnly: boolean;
};

const route = useRoute();
const coreStore = useCoreStore();
const brandName = computed(() => coreStore.config?.brandName);

// The signed authorization request /mcp/oauth/authorize redirected the browser here with
const request = String(route.query.request);
const authorization = ref<Authorization | null>(null);
const error = ref('');
const resolving = ref(false);
// Full access is the default. With the plugin readOnly option every connection is read-only, so the checkbox stays
// checked and locked.
const readOnlyChosen = ref(false);
const readOnly = computed(() => authorization.value?.serverReadOnly || readOnlyChosen.value);
// AdminForth sends no frame protection headers, so a site sharing the admin panel domain could load this page in
// an invisible frame and trick a click on Allow (clickjacking). The consent is never offered inside a frame.
const framed = window.top !== window.self;

// Double-clickjacking: a page asks for a double click, swaps itself for this one on the first click, and the second
// click lands on Allow before anyone can read it. Allow is enabled only once the page has been visible and focused
// for a moment, and disabled again whenever it loses either.
const armed = ref(false);
let armTimer: ReturnType<typeof setTimeout> | undefined;

function disarm() {
  clearTimeout(armTimer);
  armed.value = false;
}

function arm() {
  disarm();
  if (document.visibilityState === 'visible' && document.hasFocus()) {
    armTimer = setTimeout(() => { armed.value = true; }, ALLOW_DELAY_MS);
  }
}

function onVisibilityChange() {
  if (document.visibilityState === 'visible') arm();
  else disarm();
}

onBeforeUnmount(() => {
  disarm();
  window.removeEventListener('focus', arm);
  window.removeEventListener('blur', disarm);
  document.removeEventListener('visibilitychange', onVisibilityChange);
});

onMounted(async () => {
  if (framed) return;
  window.addEventListener('focus', arm);
  window.addEventListener('blur', disarm);
  document.addEventListener('visibilitychange', onVisibilityChange);
  const response = await callAdminForthApi({
    method: 'GET',
    path: `/mcp/oauth/authorization?request=${encodeURIComponent(request)}`,
  });
  if (response?.error) {
    error.value = response.error_description;
  } else if (response) {
    authorization.value = response;
    // the delay counts from when the buttons are on the screen
    await nextTick();
    arm();
  }
});

async function resolve(approved: boolean) {
  resolving.value = true;
  const response = await callAdminForthApi({
    method: 'POST',
    path: '/mcp/oauth/authorization',
    body: { request, approved, readOnly: readOnlyChosen.value },
  });
  if (response?.redirectUrl) {
    window.location.href = response.redirectUrl;
    return;
  }
  resolving.value = false;
  if (response?.error) {
    authorization.value = null;
    error.value = response.error_description;
  }
}
</script>
