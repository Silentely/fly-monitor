import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles/theme.css';
import { ToastProvider, ConfirmProvider } from './components/ui';
import { App } from './App';

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ToastProvider>
      <ConfirmProvider>
        <App />
      </ConfirmProvider>
    </ToastProvider>
  </React.StrictMode>,
);
