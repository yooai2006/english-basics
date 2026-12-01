import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import exportedContent from '../dist/content.json?raw';
import { App } from './App';
import type { Lesson } from './learning';
import './style.css';

const { lessons } = JSON.parse(exportedContent) as { lessons: Lesson[] };
const lesson = lessons.find(({ number }) => number === 1);

createRoot(document.getElementById('root')!).render(
  <StrictMode><App lesson={lesson} /></StrictMode>,
);
