import { chromium } from '@playwright/test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const baseURL = process.env.E2E_BASE_URL || 'http://127.0.0.1:5190'
const results = []
async function run(name, check, mobile = false) {
  const context = await browser.newContext({ baseURL, viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 } })
  const page = await context.newPage(); page.setDefaultTimeout(12000)
  const errors = []; page.on('pageerror', e => errors.push(e.message))
  try {
    await check(page,context); assert.deepEqual(errors,[])
    await mkdir('test-results/face-handoff',{recursive:true})
    await page.screenshot({path:`test-results/face-handoff/UX-${name}.png`,fullPage:true})
    results.push({name,result:'PASS'}); console.log(name+' PASS')
  } catch(e) { results.push({name,result:'FAIL',reason:e.message,errors}); console.error(name+' FAIL '+e.message); process.exitCode=1 }
  finally { await context.close() }
}
async function login(page,context) {
  const response=await context.request.post('/api/auth/login',{data:{username:'viewer',password:'123456'}})
  assert.equal(response.status(),200); const loginVO=(await response.json()).data
  await page.goto('/login'); await page.evaluate(vo=>sessionStorage.setItem('population_user_v2',JSON.stringify({accessToken:vo.token,tokenType:vo.tokenType})),loginVO)
  await page.goto('/face/manage');await page.locator('.face-overview').waitFor();return loginVO.token
}
async function prepareUpdate(page) {
  await page.goto('/face/register?purpose=update');await page.locator('.face-checkbox').click()
  await page.locator('#face-password').fill('123456');await page.getByRole('button',{name:'验证密码并开始采集'}).click()
  await page.getByRole('heading',{name:'确认本次采集',exact:true}).waitFor({timeout:20000})
}
await run('mobile-password-fallback',async page=>{
  await page.goto('/face/login');await page.locator('#face-account').fill('viewer')
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
  await page.getByRole('button',{name:'返回密码登录',exact:true}).click()
  await page.waitForURL(url=>url.pathname==='/login')
  assert.ok(page.url().includes('username=viewer'))
},true)
await run('cancel-during-capture',async page=>{
  let uploads=0;page.on('request',r=>{if(new URL(r.url()).pathname==='/api/auth/face/login')uploads++})
  await page.goto('/face/login');await page.locator('#face-account').fill('viewer')
  await page.getByRole('button',{name:'开始人脸验证',exact:true}).click();await page.locator('.face-camera').waitFor()
  await page.getByRole('button',{name:'取消采集，使用密码登录',exact:true}).click();await page.waitForURL(url=>url.pathname==='/login')
  await page.waitForTimeout(3500);assert.equal(uploads,0);assert.equal(await page.locator('.face-camera').count(),0)
})
await run('late-challenge-cancel',async page=>{
  let release,received; const hold=new Promise(resolve=>release=resolve), pending=new Promise(resolve=>received=resolve)
  let uploads=0;page.on('request',r=>{if(new URL(r.url()).pathname==='/api/auth/face/login')uploads++})
  await page.route('**/api/auth/face/challenge',async route=>{const response=await route.fetch();received();await hold;try{await route.fulfill({response})}catch{}})
  await page.goto('/face/login');await page.locator('#face-account').fill('viewer');await page.getByRole('button',{name:'开始人脸验证',exact:true}).click()
  await pending;await page.getByRole('button',{name:'返回密码登录',exact:true}).click();await page.waitForURL(url=>url.pathname==='/login')
  release();await page.waitForTimeout(700);assert.equal(uploads,0);assert.equal(await page.locator('.face-camera').count(),0)
})
await run('cancel-upload-query-result',async(page,context)=>{
  const jwt=await login(page,context)
  let release,received;const hold=new Promise(resolve=>release=resolve),pending=new Promise(resolve=>received=resolve)
  let uploads=0
  await page.route('**/api/me/face/template/update',async route=>{uploads++;const response=await route.fetch();assert.equal(response.status(),200);received();await hold;try{await route.fulfill({response})}catch{}})
  await prepareUpdate(page);await page.getByRole('button',{name:'确认并提交',exact:true}).click();await pending
  await page.getByRole('button',{name:'停止等待并查询结果',exact:true}).click()
  await page.getByRole('heading',{name:'已停止等待，服务端结果待确认',exact:true}).waitFor()
  await page.getByText('已重新查询本人状态，请返回管理页核对登记与更新时间。',{exact:true}).waitFor()
  release();await page.waitForTimeout(700)
  assert.equal(uploads,1);assert.equal(await page.getByRole('heading',{name:'人脸信息已更新',exact:true}).count(),0)
  const response=await context.request.get('/api/auth/me',{headers:{Authorization:`Bearer ${jwt}`}});assert.equal(response.status(),200)
})
for (const status of [413,502]) await run('non-json-'+status,async(page,context)=>{
  const jwt=await login(page,context);let uploads=0
  await page.route('**/api/me/face/template/update',async route=>{uploads++;await route.fulfill({status,contentType:'text/html',body:'<h1>Local proxy failure fixture</h1>'})})
  await prepareUpdate(page);await page.getByRole('button',{name:'确认并提交',exact:true}).click()
  await page.getByRole('heading',{name:status===413?'采集数据超过限制，请重新采集':'请求未完成，结果尚未确认',exact:true}).waitFor()
  if(status===502) await page.getByText(/已查询本人最新状态/).waitFor()
  await page.waitForTimeout(700);assert.equal(uploads,1)
  const response=await context.request.get('/api/auth/me',{headers:{Authorization:`Bearer ${jwt}`}});assert.equal(response.status(),200)
})
await writeFile('test-results/face-handoff/ux-results.json',JSON.stringify(results,null,2))
await browser.close()
