<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { BfGameLoader } from '@/components/common'
import { authService } from '@/services/authService'
import { RETURN_PATH_KEY, safeReturnUrl, takeReturnUrl } from '@/services/authReturn'
import '@/styles/modern-minimal.css'

const router = useRouter()
const error = ref<string | null>(null)

onMounted(async () => {
  const urlParams = new URLSearchParams(window.location.search)
  const code = urlParams.get('code')
  const errorParam = urlParams.get('error')

  if (errorParam) {
    error.value = `Discord authorization was denied or failed: ${errorParam}`
    return
  }

  if (!code) {
    error.value = 'No authorization code received from Discord.'
    return
  }

  try {
    await authService.handleDiscordCallback(code)
    const returnPath = safeReturnUrl(sessionStorage.getItem(RETURN_PATH_KEY))
    sessionStorage.removeItem(RETURN_PATH_KEY)
    const returnUrl = takeReturnUrl()
    if (returnUrl) {
      window.location.replace(returnUrl)
      return
    }
    if (returnPath && new URL(returnPath).origin === window.location.origin) {
      window.location.replace(returnPath)
      return
    }
    router.replace('/v4/dashboard')
  } catch (err) {
    console.error('Discord callback error:', err)
    error.value = err instanceof Error ? err.message : 'An unknown error occurred during Discord authentication.'
  }
})

const redirectToHome = () => router.push('/v4/servers/bf1942')
</script>

<template>
  <div class="mm mm-callback">
    <div class="mm-callback__panel">
      <template v-if="error">
        <div class="mm-eyebrow mm-eyebrow--strong">Authentication failed</div>
        <p class="mm-callback__msg">{{ error }}</p>
        <button type="button" class="mm-btn mm-btn--accent" @click="redirectToHome">Return home</button>
      </template>
      <template v-else>
        <div class="mm-eyebrow mm-eyebrow--strong">Signing in with Discord</div>
        <BfGameLoader status-text="Signing you in" />
      </template>
    </div>
  </div>
</template>

<style scoped>
.mm-callback {
  min-height: 100vh;
  background: var(--mm-bg);
  display: grid;
  place-items: center;
  padding: 32px;
}

.mm-callback__panel {
  max-width: 460px;
  width: 100%;
  border: 1px solid var(--mm-rule);
  border-radius: 2px;
  padding: 32px;
  background: var(--mm-bg-soft);
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.mm-callback__msg {
  font-family: var(--mm-font-display);
  font-size: 14px;
  color: var(--mm-ink-soft);
  line-height: 1.5;
  margin: 0;
}
</style>
