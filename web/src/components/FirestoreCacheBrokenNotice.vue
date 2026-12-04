<script setup lang="ts">
import { firestoreCacheBroken } from '@/services/firestoreCacheHealth'
</script>

<template>
  <div role="alert">
    <section
      v-if="firestoreCacheBroken"
      aria-labelledby="firestore-cache-broken-heading"
      tabindex="0"
      class="fixed inset-x-4 top-4 z-60 mx-auto max-w-xl max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-lg bg-accent p-4 text-on-solid shadow-lg"
    >
      <h2 id="firestore-cache-broken-heading" class="font-medium">端末の保存データが壊れている可能性があります</h2>
      <p class="mt-1 text-sm">
        タスクを読み込めません。サーバーのデータは消えていません。まずページを再読み込みしてください。直らないときは、下の手順でこのサイトの保存データを消してから再読み込みしてください。
      </p>
      <p class="mt-2 text-sm font-medium">
        オフライン中に保存して、まだ送られていない変更は消えます。<br />消したあとはログインし直してください。
      </p>
      <ul class="mt-2 list-disc space-y-1 pl-5 text-sm">
        <li>
          <strong>Chrome（パソコン）:</strong> アドレスバー左端のアイコンを押し、「サイトの設定」を開いて「データを削除」を押す
        </li>
        <li>
          <strong>Safari（Mac）:</strong> 「設定」の「プライバシー」で「Webサイトデータを管理」を開き、このサイトを選んで「削除」を押す
        </li>
        <li>
          <strong>Safari（iPhone）:</strong> 設定アプリの「アプリ」から「Safari」、「詳細」、「Webサイトデータ」を開き、このサイトを左にスワイプして削除する
        </li>
      </ul>
    </section>
  </div>
</template>
