import	{ readFileSync				}	from 'fs'
import	{ default as express 		}	from 'express'
import	{ getLocalDB				}	from '../connect_db.mjs'
import	{ ItemImporter				}	from './items.js'
import	{ VoiceReader				}	from './voice-reader.js'
import	{ ItemExporter				}	from './export.js'
import	{ Translator				}	from './translations.js'
import	{ Nominatim					}	from './nominatim.js'
import	{ Locator					}	from './geo-locator.js'
import	{ fileURLToPath				}	from 'url'

import	fetch							from 'node-fetch'
import	multer							from 'multer'
import	FormData 						from 'form-data'
import	icUtils							from '../ic-utils.js'
import	path							from 'path'
import	bodyParser 						from 'body-parser'
import { notEqual } from 'assert'

const { mailToAdmin }	=	icUtils


const __dirname 		=	path.dirname(fileURLToPath(import.meta.url))
const itemConfig		=	await import('./ic-item-config.cjs')
const config			=	JSON.parse(readFileSync(path.resolve(__dirname, '../config/config.json'), 'utf8'))
const db 				=	await getLocalDB(config.db.port, config.db.name, config.db.credentials.username, config.db.credentials.password)
const app				=	express()
const jsonParser 		=	bodyParser.json()
const publicApiConfig	=	config.publicApi
const voiceReaderConfig	=	config.voiceReader
const translationKeys	=	(({googleTranslateApiKey, deepLApiKey}) => ({googleTranslateApiKey, deepLApiKey}))(config)


if(!config.frontendUrl) 		throw new Error("PublicApi: missing config.frontendUrl.")
if(!config.nominatimUserAgent) 	throw new Error("PublicApi: missing config.nominatimUserAgent.")	

const nominatim			=	new Nominatim(
								{
									city: undefined, 
									country: 'Germany', 
									//state: ['Berlin', 'Brandenburg']
								},
								config.frontendUrl,
								config.nominatimUserAgent
							)

const translator		=	new Translator(db, translationKeys)
const locator			=	new Locator(db, nominatim)

const itemImporter		=	new ItemImporter({
								db,
								publicApiConfig,
								translator,
								locator,
								itemConfig
							})

const itemExporter		=	new ItemExporter({
								db,
								config
							})

const voiceReader		=	voiceReaderConfig && new VoiceReader({
								db,
								voiceReaderConfig,
								itemConfig
							})


const force_remote_item_update = 	!!process.argv.find( arg => arg.match(/--force-remote-item-update/) )


function checkPublicApiConfig(config){

	Object.entries(config.remoteItems || {})
	.forEach( ([key, remoteItemConfig]) => {
		if(!remoteItemConfig.script) 			console.error(`Missing config.remoteItems.${key}.script 		(must be a filename)`)
		if(!remoteItemConfig.url) 				console.error(`Missing config.remoteItems.${key}.url			(must be a url)`)
		if(!remoteItemConfig.sourceName) 		console.error(`Missing config.remoteItems.${key}.sourceName		(must be a string)`)
		if(!remoteItemConfig.sourceUrl) 		console.error(`Missing config.remoteItems.${key}.sourceUrl		(must be a url)`)
		if(!remoteItemConfig.baseLanguage) 		console.warn(`Missing config.remoteItems.${key}.baseLanguage	(must be a string; de, en, fr ... )`)
		if(!remoteItemConfig.targetLanguages) 	console.warn(`Missing config.remoteItems.${key}.targetLanguages	(must be an Array; ['de', 'en', 'fr', ... ]`)

		if(remoteItemConfig.targetLanguages && !Array.isArray(remoteItemConfig.targetLanguages)) 
												console.error(`config.remoteItems.${key}.targetLanguages must be an Array; ['de', 'en', 'fr', ... ]`)

	})
}


function handle(fn){	
	return async (req, res, ...args) => {
		try{
			await fn(req, res, ...args)
		} catch(e) {
			console.log(e)
			console.log('STACK', e.stack)
			mailToAdmin(e.stack , config)
			res.status(500).send(e)
		}
	}
}


checkPublicApiConfig(publicApiConfig)



app.use(function(req, res, next) {
	res.header('Access-Control-Allow-Credentials', 	true)
	res.header('Access-Control-Allow-Origin', 		req.headers.origin)
	res.header('Access-Control-Allow-Methods', 		'GET, OPTIONS, POST')
	res.header('Access-Control-Allow-Headers', 		'X-Requested-With, X-HTTP-Method-Override, Content-Type, Accept')
	next()		
})

app.get('/items', 					handle( async (req, res) => res.status(200).send( await itemImporter.getItems(force_remote_item_update)  ) ) )


app.post('/items/export/:lang/csv', jsonParser,	
									handle( async (req, res) => {
										res.setHeader('Content-Type', 'plain/text; charset=utf-8')
										const path = req.originalUrl
										await itemExporter.storeCsvFile(__dirname, req.params.lang, req.body || {})
										res.status(200).send(`GET ${path}`) 	
									}))

app.get('/items/export/:lang/csv', handle( async (req, res) => {
										res.setHeader('Content-Type', 'text/csv; charset=utf-8')
										res.setHeader('content-disposition', "attachment; filename=\"" + itemExporter.getCsvFilename(req.params.lang) )
										res.status(200).send (await itemExporter.getCsvFile(__dirname, req.params.lang) )	
									}))

app.get('/geo-guess',				handle( async( req, res) => {

										await	nominatim.validateRequest(req.query)
												.then(
													async ()	=> res.status(200).send( await nominatim.getCoordinates(req.query) ),
													error 		=> res.status(400).send({error: error.message})
												)

									}))

if(config.bfz){
	const difyApiKey		= config.bfz.difyApiKey	
	const difyApiEndpoint	= config.bfz.difyApiEndpoint

	if(!difyApiKey) throw "Missing: config.bfz.difyApiKey"
	if(!difyApiEndpoint) throw "Missing: config.bfz.difyApiEndpoint"

	app.post('/description'	,		jsonParser,
									handle( async (req, res) => {
										const originalDescription 	= 	(req.body.description || "").trim()

										console.log("BODY:", req.body)

										if(!originalDescription){
											res.status(400).send("Missing from body: .description")
											return
										}

										const url					= 	`${difyApiEndpoint}/workflows/run`
										const headers				= 	{
																			'Authorization': `Bearer ${difyApiKey}`,
																			"Content-Type": "application/json"
																		}

										const inputs				=	{																		
																			originalDescription
																		}	

										const user					=	"BfZ"				

										const response 				= 	await fetch(
																			url,
																			{
																				method: "POST",
																				headers,	
																				body:	JSON.stringify({
																					inputs,
																					user: 			"BfZ",
																					response_mode: 	"blocking",
																				})
																			}
																		)

										if(response.status && response.status > 299){
											res.status(result.status).send(result.message)
											return
										}

										const result				=	await response.json()

										const data					=	result.data

										if(!data || !data.outputs){
											res.status(500).send(`No data/outputs in respose: ${data}`)
											return
										}

										const outputs				=	data.outputs

										const newDescription		= 	outputs.description
										const notes					=	outputs.notes


										if(!newDescription){
											res.status(500).send(`No data in respose. Notes: ${notes}`)
											return
										}

										res.setHeader('Content-Type', 'application/json; charset=utf-8')
										res.status(200).send(JSON.stringify(outputs))
									}))
}

if(config.ai){

	const difyApiKey 		= config.ai.difyApiKey
	const difyApiEndpoint	= config.ai.difyApiEndpoint
	const jsonSchemaUrl 	= config.ai.jsonSchemaUrl
	const tagsUrl			= config.ai.tagsUrl
	const audience			= config.ai.audience
	const platformName		= config.title
	const platformUrl		= config.frontendUrl

	if(!difyApiKey) 		throw "missing config.ai.difyApiKey"
	if(!difyApiEndpoint) 	throw "missing config.ai.difyApiEndpoint"
	if(!jsonSchemaUrl) 		throw "config.ai.jsonSchemaUrl"
	if(!tagsUrl) 			throw "config.ai.tagsUrl"
	if(!platformName) 		throw "config.title"
	if(!platformUrl) 		throw "config.frontendUrl"

	app.post('/temp-upload',		multer().single('aifile'),
									handle( async (req, res) => {										

										const formData 	= new FormData();
										const url		= `${difyApiEndpoint}/files/upload`										


										formData.append("file", req.file.buffer, req.file.originalname)
										formData.append("user", platformName)

										const response	=	await fetch( url, {
																method: "POST",
																headers: {
																	"Authorization" : `Bearer ${difyApiKey}`,
																},
																body: formData
															})

										const result	=	await response.json()

										console.log({result})


										res.status(201).send( {id: result.id, mime_type: result.mime_type})


									})),
	app.post('/content-to-entry',	jsonParser,
									handle( async (req,res) => {

										const freeTextData		= 	req.body.text
										const doc				= 	req.body.document

										if(!freeTextData && !doc){
											res.status(400).send("missing data")
											return
										}

										const inputs	= 	{ 
																	freeTextData, 
																	document: doc,
																	audience, 
																	jsonSchemaUrl, 
																	tagsUrl, 
																	platformName, 
																	platformUrl 
																}
										const url		= 	`${difyApiEndpoint}/workflows/run`

										const response	=	await fetch( url, {
																method: "POST",
																headers: {
																	"Authorization" : `Bearer ${difyApiKey}`,
																	"Content-Type"	: "application/json"
																},
																body:	JSON.stringify({
																	inputs,
																	user: 			platformName,
																	response_mode: 	"blocking",
																})
															})

										if(response.status && response.status > 299){
											res.status(json.status).send(json.message)
											return
										}

										const json		=	await response.json()

										const { data, ...meta} = json

										console.log({json})

										if(!data){
											res.status(500).send("No data in respose.")
											return
										}

										if(data.error) res.status(500).send(data.error)

										try{
											const { outputs, ...dataMeta } = data
											const entry			= outputs.entry

											const entryMatch 	= entry.match(/{(.*)}/s)

											if(!entryMatch){
												res.status(500).send("No entry in respose.")
												return
											}

											const rawEntityData = entryMatch[0]
											const entityData	= JSON.parse(rawEntityData)

											res.setHeader('Content-Type', 'application/json; charset=utf-8')
											res.status(200).send(JSON.stringify(entityData))

											return 

										} catch(e) {
											console.log(e)
											res.status(500).send('Something went wrong...')
										}


									}))

}

if(voiceReaderConfig){
	app.get('/voice-reader/:itemId/html/:lang',		handle( async (req,res)	=> 	res.status(200).send(await voiceReader.getHtmlToRead(req.params.itemId, req.params.lang) )))
	app.get('/voice-reader/:itemId/audio/:lang',	handle( async (req,res) => 	{

														const itemId 			= req.params.itemId
														const lang				= req.params.lang
														const {headers, blob} 	= await voiceReader.getAudio(`/voice-reader/${itemId}/html/${lang}`, lang)

														Object.entries(headers).forEach( ([header, value]) =>  res.header(header, value) ) 

														res.status(200)	
														res.send(Buffer.from(await blob.arrayBuffer()))
													}))
}

console.log('Listening on port', config.publicApi.port)

app.listen(config.publicApi.port)




