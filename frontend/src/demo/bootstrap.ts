import { installDemoTransport } from '../api/request';
import { demoRequest, resetDemo } from './transport';
import './demo.css';

installDemoTransport({ request: demoRequest, reset: resetDemo });
