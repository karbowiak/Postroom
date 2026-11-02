<script setup lang="ts">
const { data, error: loadError, refresh } = await useFetch('/api/settings/connections')
</script>
<template>
  <section class="setting-group settings-form" aria-labelledby="mail-connection-heading">
    <h3 id="mail-connection-heading" class="setting-group-title">Accounts</h3>
    <UAlert
      v-if="loadError"
      color="error"
      description="Connections could not be loaded. Refresh before editing."
    />
    <template v-else-if="!data?.mail.host">
      <h4>Connect your mailbox</h4>
      <p class="muted">Postroom indexes and syncs your IMAP mailbox. You can add more accounts afterwards.</p>
      <MailConnect @connected="refresh()" />
    </template>
    <!-- Each account carries its own incoming and outgoing servers. -->
    <MailAccountSettings v-else @changed="refresh()" />
  </section>
</template>
