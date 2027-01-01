import React from 'react';
import ReactDOM from 'react-dom/client';
import '@mantine/core/styles.css';
import App from './App';
import { withCompanyHeader } from './api/companyRequests';
import './visual-foundation.css';
import './uiux-001.css';
import { AuthProvider } from './context/AuthContext';

window.fetch = withCompanyHeader(window.fetch.bind(window));

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('Root element not found');

ReactDOM.createRoot(rootEl).render(
  <React.StrictMode>
    <AuthProvider>
      <App />
    </AuthProvider>
  </React.StrictMode>,
);
