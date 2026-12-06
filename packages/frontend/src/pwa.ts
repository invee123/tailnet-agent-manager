interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

/** Registers the app shell service worker and wires the optional install button. */
export function initPwa(installBtn: HTMLButtonElement): void {
  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => {
      void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
    });
  }

  let deferredPrompt: BeforeInstallPromptEvent | null = null;

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    installBtn.classList.remove('hidden');
  });

  installBtn.addEventListener('click', () => {
    if (!deferredPrompt) return;
    const promptEvent = deferredPrompt;
    void promptEvent.prompt().then(() =>
      promptEvent.userChoice.then((choice) => {
        if (choice.outcome === 'accepted') {
          installBtn.classList.add('hidden');
          deferredPrompt = null;
        }
      }),
    );
  });

  window.addEventListener('appinstalled', () => {
    installBtn.classList.add('hidden');
    deferredPrompt = null;
  });
}
