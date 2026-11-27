<script lang="ts">
import MarkdownIt from 'markdown-it';

const markdown = new MarkdownIt({ breaks: true, html: false });
markdown.validateLink = (href) => /^https?:\/\//i.test(href);
markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  tokens[index].attrSet('target', '_blank');
  tokens[index].attrSet('rel', 'noopener noreferrer');
  return renderer.renderToken(tokens, index, options);
};
markdown.renderer.rules.image = (tokens, index, options, env, renderer) =>
  markdown.utils.escapeHtml(renderer.renderInlineAsText(tokens[index].children ?? [], options, env));
</script>

<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{ text: string }>();
const html = computed(() => markdown.render(props.text));
</script>

<template>
  <div class="markdown-message" v-html="html"></div>
</template>
