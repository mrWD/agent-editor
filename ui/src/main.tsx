import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import '@fontsource-variable/space-grotesk';
import './styles/app.css';

import { render } from 'solid-js/web';
import { App } from './app/App';
import { watchLoad } from './core/load';
import { watchNotifications } from './core/notify';
import { watchRequests } from './core/requests';
import { watchSettings } from './core/settings';
import { startStore } from './core/store';
import { startTheme } from './core/theme';
import { answerFlushes } from './core/unsaved';

startTheme();
startStore();
watchRequests();
watchSettings();
watchNotifications();
watchLoad();
// Before the app closes, everything typed and not saved yet is handed to the core.
answerFlushes();
render(() => <App />, document.getElementById('root')!);
