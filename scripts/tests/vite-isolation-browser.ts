import { runtimeConfig } from '../../src/shared/config/runtimeConfig.ts'

document.body.textContent = JSON.stringify({ public: runtimeConfig, env: import.meta.env })
