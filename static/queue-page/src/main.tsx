import { view } from '@forge/bridge';
import { createRoot } from 'react-dom/client';
import { App } from './App';

// Follow the host's light/dark theme: the palette reads ADS tokens first.
void view.theme.enable();
createRoot(document.getElementById('root')!).render(<App />);
