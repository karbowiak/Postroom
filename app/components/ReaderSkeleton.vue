<script setup lang="ts">
/** A message in outline while it opens: the sender line, the subject and a few paragraphs. */
const paragraphs = [
  ['94%', '88%', '62%'],
  ['90%', '96%', '84%', '40%'],
  ['72%', '50%'],
]
</script>

<template>
  <div class="reader-skeleton" role="status" aria-label="Loading message">
    <div class="reader-skeleton-head">
      <USkeleton class="reader-skeleton-avatar" />
      <div class="reader-skeleton-lines">
        <USkeleton class="reader-skeleton-line" style="width: 34%" />
        <USkeleton class="reader-skeleton-line is-title" style="width: 72%" />
        <USkeleton class="reader-skeleton-line" style="width: 46%" />
      </div>
    </div>
    <div v-for="(paragraph, index) in paragraphs" :key="index" class="reader-skeleton-lines">
      <USkeleton
        v-for="(width, line) in paragraph"
        :key="line"
        class="reader-skeleton-line"
        :style="{ width }"
      />
    </div>
  </div>
</template>

<style>
.reader-skeleton {
  display: grid;
  gap: 28px;
  align-content: start;
  padding: 22px 28px;
}

.reader-skeleton-head {
  display: flex;
  gap: 14px;
  align-items: flex-start;
  padding-bottom: 20px;
  border-bottom: 1px solid var(--line);
}

.reader-skeleton-avatar {
  flex-shrink: 0;
  width: 44px;
  height: 44px;
  border-radius: 50%;
}

.reader-skeleton-lines {
  display: grid;
  flex: 1;
  gap: 10px;
}

.reader-skeleton-line {
  height: 10px;
  border-radius: 999px;
}

.reader-skeleton-line.is-title {
  height: 16px;
}

@media (width < 700px) {
  .reader-skeleton {
    padding: 16px;
  }
}
</style>
