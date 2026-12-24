import { StrictMode } from 'react';
import { MotionConfig } from 'motion/react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/hanken-grotesk/wght.css';
import '@fontsource-variable/newsreader/standard.css';
import '@fontsource-variable/newsreader/standard-italic.css';
import '@fontsource-variable/jetbrains-mono/wght.css';
import './styles/tokens.css';
import './styles/app.css';
import './styles/motion.css';
import './styles/lightbox.css';
import './styles/mobile-modals.css';
import './styles/g2-corners.css';
import { installG2Fallback } from './lib/g2-fallback';
import { App } from './App';
import { G2ShadowFilters } from './components/G2ShadowFilters';
import { FeedbackProvider } from './components/FeedbackProvider';

const root = document.getElementById('root');
if (!root) throw new Error('QorkBot Web root element was not found.');
installG2Fallback();

createRoot(root).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <G2ShadowFilters />
      <FeedbackProvider><App /></FeedbackProvider>
    </MotionConfig>
  </StrictMode>,
);
