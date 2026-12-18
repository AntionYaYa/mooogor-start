<script lang="ts">
  import { ArrowUp, ArrowUpRight, Bookmark, BookmarkCheck, Check, Copy, HatGlasses, X } from "@lucide/svelte";
  import { onDestroy, tick } from "svelte";
  import BkmkIcon from "./BkmkIcon.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import Button from "./components/Button.svelte";
  import G from "./components/G.svelte";
  import Icon from "./components/Icon.svelte";
  import T from "./components/T.svelte";
  import { notifyBookmarksUpdated, updateBookmark } from "./browser/bookmarks";
  import { clearWebPreviewRules, installWebPreviewRules, parseWebPreviewUrl, type WebPreviewSource } from "./browser/webPreview";
  import { updateWebSiteAddress } from "./DB/websites";
  import { t } from "./utils/i18n";

  type Phase = "preparing" | "loading" | "ready" | "permission" | "failed";
  type Destination = "current" | "tab" | "incognito";
  type SavedLink = WebPreviewSource & { url: string };
  type Attempt = {
    url: URL;
    tabId?: number;
    frameId?: number;
    documentId?: string;
    retriedOrigins: Set<string>;
    ruleIds: number[];
    historyLength: number;
  };

  const MAX_RETRY_ORIGINS = 5;

  let { newTabOpen = false }: { newTabOpen?: boolean } = $props();
  const preferredDestination = $derived(newTabOpen ? "tab" : "current");

  let dialog: HTMLDialogElement;
  let previewPanel: HTMLDivElement;
  let previewFrame = $state<HTMLIFrameElement>();
  let updateDialog = $state<HTMLDialogElement>();
  let target = $state<URL | null>(null);
  const siteOrigin = $derived(target?.origin);
  let frameSrc = $state<string | null>(null);
  let phase = $state<Phase>("preparing");
  let errorKey = $state("");
  let actionError = $state("");
  let actionSuccess = $state<"copied" | "saved" | null>(null);
  let savedLink = $state.raw<SavedLink>();
  let updateConfirmation = $state.raw<{ source: SavedLink; href: string } | null>(null);
  let savingAddress = $state(false);
  const updateLabel = $derived(savedLink?.type === "website" ? "nt_web_preview_update_website" : "nt_web_preview_update_bookmark");
  const updatedLabel = $derived(savedLink?.type === "website" ? "nt_web_preview_website_updated" : "nt_web_preview_bookmark_updated");
  let closing = $state(false);
  let historyIndex = $state(-1);
  let goingBack = $state(false);
  const canGoBack = $derived(historyIndex > 0 && !goingBack && phase === "ready");
  let attempt: Attempt | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let copyFeedbackTimeout: ReturnType<typeof setTimeout> | undefined;
  let backTimeout: ReturnType<typeof setTimeout> | undefined;
  let previewHistory: string[] = [];
  let useAddressHistory = false;
  let ruleUpdate = Promise.resolve();
  let pressedBackdrop = false;

  export function open(url: URL, source?: WebPreviewSource) {
    if (dialog.open) return;
    target = url;
    actionError = "";
    clearActionSuccess();
    savedLink = source ? { ...source, url: url.href } : undefined;
    const current: Attempt = {
      url, retriedOrigins: new Set(), ruleIds: [], historyLength: window.history.length,
    };
    attempt = current;
    phase = "preparing";
    // Use native autofocus to place initial focus on the preview panel.
    previewPanel.autofocus = true;
    dialog.showModal();
    void start(current);
  }

  async function start(current: Attempt) {
    try {
      const tab = await browser.tabs.getCurrent();
      if (attempt !== current) return;
      if (tab?.id == null || tab.id < 0) {
        fail("nt_web_preview_unavailable");
        return;
      }
      current.tabId = tab.id;
      const navigation = browser.webNavigation;
      navigation.onBeforeNavigate.addListener(onBeforeNavigate);
      navigation.onCommitted.addListener(onCommitted);
      navigation.onDOMContentLoaded.addListener(onFrameReady);
      navigation.onCompleted.addListener(onFrameReady);
      navigation.onHistoryStateUpdated.addListener(onAddressChanged);
      navigation.onReferenceFragmentUpdated.addListener(onAddressChanged);
      navigation.onErrorOccurred.addListener(onNavigationError);
      resetPreviewHistory();
      beginFrameLoad(current);
      frameSrc = current.url.href;
    } catch {
      if (attempt === current) fail("nt_web_preview_unavailable");
    }
  }

  function beginFrameLoad(current: Attempt) {
    clearTimeout(timeout);
    current.documentId = undefined;
    phase = "loading";
    timeout = setTimeout(() => {
      if (attempt !== current || phase !== "loading") return;
      // A committed document can still be usable while a script or resource
      // delays DOMContentLoaded. Let the browser finish loading it in view.
      if (current.documentId) phase = "ready";
      else fail("nt_web_preview_timeout");
    }, 20_000);
  }

  function releaseRules(current: Attempt | undefined) {
    if (!current) return;
    ruleUpdate = ruleUpdate.then(async () => {
      await clearWebPreviewRules(current.ruleIds);
      current.ruleIds = [];
    }).catch(console.warn);
  }

  function stopAttempt() {
    clearTimeout(timeout);
    finishBack();
    if (attempt?.tabId !== undefined) {
      const navigation = browser.webNavigation;
      navigation?.onBeforeNavigate.removeListener(onBeforeNavigate);
      navigation?.onCommitted.removeListener(onCommitted);
      navigation?.onDOMContentLoaded.removeListener(onFrameReady);
      navigation?.onCompleted.removeListener(onFrameReady);
      navigation?.onHistoryStateUpdated.removeListener(onAddressChanged);
      navigation?.onReferenceFragmentUpdated.removeListener(onAddressChanged);
      navigation?.onErrorOccurred.removeListener(onNavigationError);
    }
    releaseRules(attempt);
    attempt = undefined;
  }

  function finishClose() {
    stopAttempt();
    resetPreviewHistory();
    clearActionSuccess();
    updateConfirmation = null;
    updateDialog?.close();
    frameSrc = null;
    pressedBackdrop = false;
    target = null;
    savedLink = undefined;
    errorKey = "";
    dialog?.close();
    dialog?.style.removeProperty("--preview-exit-start");
    closing = false;
  }

  async function close() {
    if (!dialog.open || closing) return;
    dialog.style.setProperty("--preview-exit-start", getComputedStyle(dialog).transform);
    stopAttempt();
    closing = true;
    await tick();
    if (!closing) return;
    await Promise.allSettled(dialog.getAnimations().map((animation) => animation.finished));
    if (closing) finishClose();
  }

  function isBackdrop(event: MouseEvent) {
    if (event.target !== dialog) return false;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
  }

  function handleBackdropClick(event: MouseEvent) {
    const dismiss = pressedBackdrop && isBackdrop(event);
    pressedBackdrop = false;
    if (dismiss) close();
  }

  function fail(key: string) {
    stopAttempt();
    frameSrc = null;
    errorKey = key;
    phase = "failed";
  }

  function permissionFor(url: URL) {
    return { origins: [`${url.protocol}//${url.hostname}/*`] };
  }

  async function checkRetryPermission(current: Attempt, failedUrl: URL) {
    clearTimeout(timeout);
    releaseRules(current);
    current.documentId = undefined;
    current.url = failedUrl;
    phase = "preparing";
    showAddress(failedUrl);
    try {
      const granted = await browser.permissions.contains(permissionFor(current.url));
      if (attempt !== current) return;
      if (granted) await retryWithRules(current);
      else phase = "permission";
    } catch {
      if (attempt === current) fail("nt_web_preview_rules_failed");
    }
  }

  async function grantAndRetry() {
    const current = attempt;
    if (phase !== "permission" || !current) return;
    phase = "preparing";
    try {
      // Chrome requires the permission prompt to start from this click.
      const granted = await browser.permissions.request(permissionFor(current.url));
      if (attempt !== current) return;
      if (granted) await retryWithRules(current);
      else fail("nt_web_preview_permission");
    } catch {
      if (attempt === current) fail("nt_web_preview_rules_failed");
    }
  }

  async function retryWithRules(current: Attempt) {
    const tabId = current.tabId;
    if (tabId === undefined) return;
    current.retriedOrigins.add(current.url.origin);
    const install = ruleUpdate.then(async () => {
      if (attempt !== current) return;
      current.ruleIds = await installWebPreviewRules(tabId, current.url);
    });
    ruleUpdate = install.catch(() => {});
    await install;
    if (attempt === current) replaceFrameAddress(current, current.url);
  }

  function replaceFrameAddress(current: Attempt, url: URL) {
    const frameWindow = previewFrame?.contentWindow;
    if (!frameWindow) throw new Error("Preview frame is unavailable");
    const sameDocument = phase === "ready" && current.documentId !== undefined &&
      target?.href.split("#", 1)[0] === url.href.split("#", 1)[0];
    if (sameDocument && target?.href === url.href) {
      finishBack();
      return;
    }
    current.url = url;
    if (!sameDocument) beginFrameLoad(current);
    // A GET in the existing frame preserves its earlier native history entries.
    frameWindow.location.replace(url.href);
    if (sameDocument) backTimeout = setTimeout(finishBack, 1500);
  }

  function onBeforeNavigate(details: Browser.webNavigation.WebNavigationBaseCallbackDetails) {
    const current = attempt;
    if (!current || (phase !== "loading" && phase !== "ready") ||
        details.tabId !== current.tabId || details.parentFrameId !== 0) return;
    if (current.frameId === undefined) {
      if (details.url.split("#", 1)[0] !== current.url.href.split("#", 1)[0]) return;
      current.frameId = details.frameId;
    }
    if (!isPreviewFrame(current, details)) return;
    if (phase === "ready") current.retriedOrigins.clear();
    current.documentId = undefined;
    current.historyLength = window.history.length;
  }

  function isPreviewFrame(current: Attempt, details: Browser.webNavigation.WebNavigationBaseCallbackDetails) {
    return details.tabId === current.tabId && details.frameId === current.frameId;
  }

  function showAddress(url: URL) {
    if (target?.href === url.href) return;
    target = url;
    actionError = "";
    clearActionSuccess();
  }

  function clearActionSuccess() {
    clearTimeout(copyFeedbackTimeout);
    actionSuccess = null;
  }

  function finishBack() {
    clearTimeout(backTimeout);
    goingBack = false;
  }

  function resetPreviewHistory() {
    finishBack();
    previewHistory = [];
    historyIndex = -1;
    useAddressHistory = false;
  }

  function goBack() {
    const current = attempt;
    if (!canGoBack || !current) return;
    goingBack = true;
    historyIndex -= 1;
    if (useAddressHistory) {
      // A blocked navigation may have replaced an entry or truncated forward
      // history. Reload the recorded address when native traversal is uncertain.
      current.retriedOrigins.clear();
      try {
        replaceFrameAddress(current, new URL(previewHistory[historyIndex]));
      } catch {
        fail("nt_web_preview_failed");
      }
      return;
    }
    // The tab's history includes its iframe. Bound traversal to entries seen in
    // this preview, so its back button cannot leave the new-tab page.
    window.history.back();
    backTimeout = setTimeout(finishBack, 1500);
  }

  function recordHistory(url: URL, details: Browser.webNavigation.WebNavigationTransitionCallbackDetails) {
    const traversal = details.transitionQualifiers.includes("forward_back");
    // Chrome reports new iframe history entries as manual_subframe. Replacing
    // the route or traversing an existing entry does not add a new back step.
    const appended = !traversal && details.transitionType === "manual_subframe";
    if (historyIndex < 0) {
      previewHistory.push(url.href);
      historyIndex = 0;
    } else if (goingBack) {
      previewHistory[historyIndex] = url.href;
      finishBack();
    } else if (appended) {
      previewHistory.length = historyIndex + 1;
      previewHistory.push(url.href);
      historyIndex += 1;
    } else if (url.href !== previewHistory[historyIndex]) {
      const existingIndex = previewHistory.indexOf(url.href);
      if (existingIndex >= 0) historyIndex = existingIndex;
      else if (traversal) {
        previewHistory = [url.href];
        historyIndex = 0;
      } else previewHistory[historyIndex] = url.href;
    }
  }

  function onCommitted(details: Browser.webNavigation.WebNavigationTransitionCallbackDetails) {
    if (!attempt || !isPreviewFrame(attempt, details) ||
        (phase !== "loading" && phase !== "ready")) return;
    if (!parseWebPreviewUrl(details.url)) return;
    attempt.documentId = details.documentId;
    onAddressChanged(details);
    // The embedding headers have been processed by the time the document
    // commits, so there is no need to retain the rules for slow resources.
    releaseRules(attempt);
  }

  function onAddressChanged(details: Browser.webNavigation.WebNavigationTransitionCallbackDetails) {
    if (!attempt || !isPreviewFrame(attempt, details) || details.documentId !== attempt.documentId) return;
    const url = parseWebPreviewUrl(details.url);
    if (!url) return;
    recordHistory(url, details);
    showAddress(url);
  }

  function onFrameReady(details: Browser.webNavigation.WebNavigationFramedCallbackDetails) {
    if (!attempt || !isPreviewFrame(attempt, details) || details.documentId !== attempt.documentId) return;
    if (phase !== "loading") return;
    clearTimeout(timeout);
    phase = "ready";
  }

  function onNavigationError(details: Browser.webNavigation.WebNavigationFramedErrorCallbackDetails) {
    const current = attempt;
    if (!current || !isPreviewFrame(current, details) ||
        (phase !== "loading" && phase !== "ready")) return;
    if (details.error === "net::ERR_ABORTED") return;
    const blocked = details.error === "net::ERR_BLOCKED_BY_RESPONSE";
    const failedUrl = parseWebPreviewUrl(details.url);
    if (blocked && failedUrl && !current.retriedOrigins.has(failedUrl.origin) &&
        current.retriedOrigins.size < MAX_RETRY_ORIGINS) {
      // Chrome can create a history entry for a blocked navigation without
      // reporting onCommitted. Its replacement should occupy that same entry.
      if (historyIndex >= 0 && !goingBack && current.retriedOrigins.size === 0) {
        const addedEntry = window.history.length > current.historyLength;
        if (addedEntry || phase === "ready") {
          if (!addedEntry) useAddressHistory = true;
          previewHistory.length = historyIndex + 1;
          previewHistory.push(failedUrl.href);
          historyIndex += 1;
        }
      }
      void checkRetryPermission(current, failedUrl);
      return;
    }
    if (failedUrl) showAddress(failedUrl);
    fail(blocked ? "nt_web_preview_blocked" : "nt_web_preview_failed");
  }

  async function openPage(destination: Destination) {
    const page = target;
    if (!page) return;
    actionError = "";
    try {
      if (destination === "incognito") await browser.windows.create({ url: page.href, incognito: true });
      else if (destination === "tab") await browser.tabs.create({ url: page.href });
      else window.location.assign(page.href);
    } catch {
      if (target === page && !closing) {
        actionError = destination === "incognito" ? "nt_web_preview_incognito_failed" : "nt_web_preview_open_failed";
      }
    }
  }

  async function copyLink() {
    const page = target;
    if (!page) return;
    clearActionSuccess();
    actionError = "";
    try {
      await navigator.clipboard.writeText(page.href);
      if (target !== page || closing) return;
      clearTimeout(copyFeedbackTimeout);
      actionSuccess = "copied";
      copyFeedbackTimeout = setTimeout(() => {
        if (actionSuccess === "copied") actionSuccess = null;
      }, 1500);
    } catch {
      if (target === page && !closing) actionError = "nt_web_preview_copy_failed";
    }
  }

  async function confirmAddressUpdate() {
    const source = savedLink;
    const page = target;
    const modal = updateDialog;
    if (!source || !page || page.href === source.url || savingAddress || !modal || modal.open) return;
    const confirmation = { source, href: page.href };
    updateConfirmation = confirmation;
    await tick();
    if (updateConfirmation === confirmation && !closing) modal.showModal();
  }

  async function dismissAddressUpdate() {
    if (!updateConfirmation) return;
    const modal = updateDialog;
    updateConfirmation = null;
    await tick();
    if (!modal?.open) return;
    await Promise.allSettled(modal.getAnimations({ subtree: true }).map((animation) => animation.finished));
    modal.close();
  }

  async function saveAddressUpdate() {
    const confirmation = updateConfirmation;
    if (!confirmation || confirmation.source !== savedLink || closing || savingAddress) return;
    const { source, href } = confirmation;
    dismissAddressUpdate();
    savingAddress = true;
    actionError = "";
    clearActionSuccess();
    try {
      let savedUrl = href;
      if (source.type === "website") {
        await updateWebSiteAddress(source.id, source.url, href);
      } else {
        const bookmark = await updateBookmark(source.id, { url: href });
        savedUrl = bookmark.url ?? href;
        notifyBookmarksUpdated();
      }
      if (savedLink !== source || closing) return;
      savedLink = { ...source, url: savedUrl };
      if (target?.href === href) actionSuccess = "saved";
    } catch {
      if (savedLink === source && !closing) {
        actionError = source.type === "website" ? "nt_web_preview_website_failed" : "nt_web_preview_bookmark_failed";
      }
    } finally {
      savingAddress = false;
    }
  }

  onDestroy(finishClose);
</script>

<svelte:window onpagehide={finishClose} />

{#snippet directAction(emphasized: boolean)}
  <Button align="c" bg={emphasized ? "var(--c-text)" : undefined} outlined={!emphasized} onclick={() => openPage(preferredDestination)}>
    <span class="status_button_label" class:primary={emphasized} class:quiet={!emphasized}>
      {#if preferredDestination === "current"}
        <span class="status_button_icon"><ArrowUp size={20} /></span>
        <T fullWidth={false}>{t("nt_web_preview_open_current_tab")}</T>
      {:else}
        <span class="status_button_icon"><ArrowUpRight size={20} /></span>
        <T fullWidth={false}>{t("nt_open_new_tab")}</T>
      {/if}
    </span>
  </Button>
{/snippet}

<dialog
  bind:this={dialog}
  class="preview_dialog"
  class:closing
  aria-label={t("nt_web_preview_open")}
  onpointerdown={(event) => (pressedBackdrop = event.isPrimary && event.button === 0 && isBackdrop(event))}
  onpointercancel={() => (pressedBackdrop = false)}
  onclick={handleBackdropClick}
  onkeydown={(event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    void close();
  }}
  oncancel={(event) => {
    event.preventDefault();
    void close();
  }}
>
  <div bind:this={previewPanel} class="preview_panel" tabindex="-1" inert={closing}>
    <div class="preview_toolbar">
      <div class="preview_location">
        {#if target && siteOrigin}
          <Button onclick={goBack} disabled={!canGoBack} title={t("nt_back")} aria-label={t("nt_back")}>
            <span class="preview_action preview_muted_icon">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M11.3 4.3a1 1 0 0 1 1.4 1.4L7.4 11H19a1 1 0 0 1 0 2H7.4l5.3 5.3a1 1 0 0 1-1.4 1.4l-7-7a1 1 0 0 1 0-1.4z" />
              </svg>
            </span>
          </Button>
          <span class="preview_site_icon"><BkmkIcon imgUrl={siteOrigin} alt="" size="s" trySiteFavicon /></span>
          <span class="preview_address" dir="ltr" title={target.href}>{siteOrigin}<span class="preview_address_suffix">{target.href.slice(siteOrigin.length)}</span></span>
          <Button onclick={copyLink} title={t(actionSuccess === "copied" ? "nt_web_preview_copied" : "nt_copy_link")} aria-label={t("nt_copy_link")}>
            <span class="preview_action preview_link_action" class:success={actionSuccess === "copied"}>
              {#if actionSuccess === "copied"}<Check size={20} color="var(--c-green)" />{:else}<Copy size={20} />{/if}
            </span>
          </Button>
          {#if savedLink}
            <Button
              onclick={confirmAddressUpdate}
              disabled={savingAddress || target.href === savedLink.url}
              title={t(actionSuccess === "saved" ? updatedLabel : updateLabel)}
              aria-label={t(updateLabel)}
            >
              <span class="preview_action preview_link_action" class:success={actionSuccess === "saved"}>
                {#if actionSuccess === "saved"}<BookmarkCheck size={20} color="var(--c-green)" />{:else}<Bookmark size={20} />{/if}
              </span>
            </Button>
          {/if}
        {/if}
      </div>
      <div class="preview_toolbar_actions">
        <Button onclick={() => openPage("incognito")} title={t("nt_open_incognito")} aria-label={t("nt_open_incognito")}>
          <span class="preview_action preview_muted_icon"><HatGlasses size={20} /></span>
        </Button>
        <Button
          onclick={() => openPage("current")}
          title={t("nt_web_preview_open_current_tab")}
          aria-label={t("nt_web_preview_open_current_tab")}
        >
          <span class="preview_action"><ArrowUp size={20} /></span>
        </Button>
        <Button onclick={() => openPage("tab")} title={t("nt_open_new_tab")} aria-label={t("nt_open_new_tab")}>
          <span class="preview_action"><ArrowUpRight size={20} /></span>
        </Button>
        <Button onclick={close} title={t("nt_web_preview_close")} aria-label={t("nt_web_preview_close")}>
          <span class="preview_action preview_muted_icon"><X size={20} /></span>
        </Button>
      </div>
    </div>
    <span class="preview_live_status" role="status">{actionSuccess ? t(actionSuccess === "copied" ? "nt_web_preview_copied" : updatedLabel) : ""}</span>
    {#if actionError}<p class="preview_notice" role="alert">{t(actionError)}</p>{/if}
    <div class="preview_body">
      {#if frameSrc}
        <iframe
          bind:this={previewFrame}
          src={frameSrc}
          title={target?.hostname}
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
          referrerpolicy="no-referrer"
          style:visibility={phase === "ready" ? "visible" : "hidden"}
        ></iframe>
      {/if}
      {#if phase !== "ready"}
        {@const loading = phase === "preparing" || phase === "loading"}
        {@const failed = phase === "failed"}
        <div class="preview_status">
          <div class="preview_status_message" role={failed ? "alert" : "status"}>
            <G vertical align="c">
              {#if loading}
                <Icon name="Loading" color="var(--c-text)" />
                <T align="c" type="l" bold>{t("nt_web_preview_loading")}</T>
              {:else}
                <Icon name="Info" color="var(--c-text)" opacity={0.6} size={32} />
                <T align="c" type="l" bold>{t("nt_web_preview_failed_title")}</T>
                <T align="c" type="s">{t(failed ? errorKey : "nt_web_preview_request_access")}</T>
              {/if}
            </G>
          </div>
          <div class="preview_status_actions">
            {#if phase === "permission"}
              <G align="c">
                <Button fill onclick={grantAndRetry}>
                  <span class="status_button_label"><T fullWidth={false}>{t("nt_web_preview_grant_retry")}</T></span>
                </Button>
              </G>
            {/if}
            <G full align="c">
              {@render directAction(failed)}
            </G>
          </div>
        </div>
      {/if}
    </div>
  </div>
</dialog>

<dialog
  bind:this={updateDialog}
  class="update_confirmation_host"
  aria-label={t(updateLabel)}
  onkeydown={(event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    dismissAddressUpdate();
  }}
  oncancel={(event) => {
    event.preventDefault();
    dismissAddressUpdate();
  }}
>
  {#if updateConfirmation}
    <ConfirmDialog
      portalTarget={updateDialog}
      title={t(updateLabel)}
      description={`${t(updateConfirmation.source.type === "website" ? "nt_web_preview_confirm_update_website" : "nt_web_preview_confirm_update_bookmark")}\n${updateConfirmation.href}`}
      onclickClose={dismissAddressUpdate}
      onConfirm={saveAddressUpdate}
    />
  {/if}
</dialog>

<style>
  .preview_dialog :global(*),
  .preview_dialog :global(*::before),
  .preview_dialog :global(*::after),
  .update_confirmation_host {
    box-sizing: border-box;
  }
  .preview_dialog {
    --preview-edge: calc(var(--gap) * 2);
    --preview-offscreen: translateY(calc(100% + var(--preview-edge)));
    position: fixed;
    inset: auto 0 var(--preview-edge);
    margin: 0 auto;
    box-sizing: border-box;
    width: min(1920px, calc(100vw - var(--preview-edge) * 2));
    height: 90dvh;
    max-width: none;
    max-height: none;
    padding: 0;
    color: var(--c-text);
    background: var(--c-bg);
    border: 1px solid var(--c-border);
    border-radius: var(--r2);
  }
  .preview_dialog[open] {
    display: flex;
    flex-direction: column;
    animation: preview-enter 200ms ease-out;
  }
  @keyframes preview-enter {
    from { transform: var(--preview-offscreen); }
    to { transform: translateY(0); }
  }
  .preview_dialog[open].closing { animation: preview-exit 200ms ease-in forwards; }
  @keyframes preview-exit {
    from { transform: var(--preview-exit-start, none); }
    to { transform: var(--preview-offscreen); }
  }
  @media (prefers-reduced-motion: reduce) {
    .preview_dialog[open], .preview_dialog[open].closing { animation: none; }
  }
  dialog::backdrop { background: rgba(0, 0, 0, 0.45); }
  .preview_panel {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    background: var(--c-bg);
    color: var(--c-text);
  }
  .preview_panel:focus { outline: none; }
  .preview_toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--gap);
    padding: var(--gap);
    border-bottom: 1px solid var(--c-border);
  }
  .preview_location, .preview_toolbar_actions { display: flex; align-items: center; gap: var(--gap); }
  .preview_toolbar :global(button) { flex: none; }
  .preview_location { min-width: 0; }
  .preview_toolbar_actions { flex: none; }
  @media (max-width: 480px) {
    .preview_toolbar { flex-wrap: wrap; }
    .preview_location { width: 100%; }
    .preview_toolbar_actions { margin-inline-start: auto; }
  }
  .preview_site_icon { display: flex; flex: none; padding: calc(var(--gap) / 2); }
  .preview_address {
    min-width: 0;
    overflow: hidden;
    padding: calc(var(--gap) / 2) var(--gap);
    font-size: var(--f-size-m);
    line-height: 20px;
    text-overflow: ellipsis;
    white-space: nowrap;
    user-select: text;
  }
  .preview_address_suffix { color: var(--c-text-1); }
  .preview_action {
    display: grid;
    place-items: center;
    padding: calc(var(--gap) * 1.5);
    color: var(--c-text);
  }
  .preview_link_action:not(.success), .preview_muted_icon { opacity: 0.6; }
  .preview_muted_icon { color: var(--c-text); }
  .preview_toolbar :global(button:disabled .preview_action) { opacity: 0.4; }
  .preview_body { flex: 1; min-height: 0; position: relative; }
  iframe { display: block; width: 100%; height: 100%; border: 0; background: white; }
  .preview_notice {
    margin: 0;
    padding: calc(var(--gap) / 2) var(--gap);
    font-size: var(--f-size-m);
    line-height: 20px;
    color: var(--c-red);
  }
  .preview_live_status { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .preview_status {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: center;
    gap: var(--gap);
    padding: calc(var(--gap) * 4);
    text-align: center;
    overflow-wrap: anywhere;
  }
  .preview_status_message { max-width: 48ch; }
  .preview_status_actions { width: max-content; max-width: 100%; }
  .status_button_label {
    display: flex;
    align-items: center;
    min-width: 0;
    padding: var(--gap);
    white-space: nowrap;
  }
  .status_button_label :global(p) { line-height: 20px; }
  .status_button_icon { display: flex; padding: calc(var(--gap) / 2); }
  .status_button_label :global(svg) { flex: none; }
  .status_button_label.primary,
  .status_button_label.primary :global(p) { color: var(--c-bg); }
  .status_button_label.quiet :global(p) { color: var(--c-text-1); }
  .status_button_label.quiet .status_button_icon { color: var(--c-text); opacity: 0.6; }
  .update_confirmation_host {
    position: fixed;
    inset: 0;
    margin: 0;
    width: 100%;
    height: 100%;
    max-width: none;
    max-height: none;
    padding: 0;
    border: 0;
    background: transparent;
  }
  .update_confirmation_host::backdrop { background: transparent; }
</style>
