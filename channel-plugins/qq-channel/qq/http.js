import { createChannelHttp } from '../lib/http.js'

export const { setTransportForTest, postJson, getJson, postBytes, getBytes, putBytes } = createChannelHttp()
