const loginButton = document.querySelector('button')
const fixtureUsername = document.currentScript?.getAttribute('data-username')
if (!loginButton || !fixtureUsername) throw new Error('homepage_fixture_login_markup')

loginButton.onclick = async () => {
  const response = await fetch('/api/v1/auth/login', { method: 'POST' })
  await response.json()
  history.pushState({}, '', '/index')
  document.body.innerHTML = `<main class="workspace"><h1>已登录首页</h1><section class="account-summary"><dl><dd>${fixtureUsername}</dd></dl></section></main>`
}
