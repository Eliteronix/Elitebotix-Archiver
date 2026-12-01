const { DBElitebotixOsuMultiMatches, DBElitebotixProcessQueue } = require('./dbObjects');
const { Op } = require('sequelize');
const { processIncompleteScores } = require('./processIncompleteScores');
const osu = require('node-osu');
const { saveOsuMultiScores, getOsuMatchV2 } = require(`${process.env.ELITEBOTIXROOTPATH}/utils`);
const { timeBehindMatchCreation, osuApiRequests, osuApiRequestsV2 } = require('./metrics.js');

module.exports = {
	async scrape() {
		// console.log('Starting scrape for new matches...');
		const fs = require('fs');

		//Check if the lastImport.json file exists
		if (!fs.existsSync('./lastImport.json')) {
			//Get the match that was most recently imported thats older than 24 hours
			let recentImport = await DBElitebotixOsuMultiMatches.findOne({
				attributes: ['matchId'],
				where: {
					createdat: {
						[Op.lt]: new Date(Date.now() - 24 * 60 * 60 * 1000),
					},
				},
				order: [['matchId', 'DESC']],
			});

			let lastImport = {
				matchId: 0,
				lastMatchFound: 0,
			};

			//If no recent import was found, set it to 0
			if (recentImport) {
				lastImport = {
					matchId: recentImport.matchId,
					lastMatchFound: recentImport.matchId,
				};
			}

			// eslint-disable-next-line no-console
			console.log('No lastImport.json file found. Setting lastImport to:', lastImport.matchId);

			//Create the lastImport.json file
			fs.writeFileSync('./lastImport.json', JSON.stringify(lastImport, null, 2), 'utf-8');
		}

		// try {
		// 	let matchResponse = await getOsuMatchV2({ client: process, matchId: '12381' });
		// } catch (error) {
		// 	if (error.message === 'Error fetching osu! match: Specified LegacyMatch\\LegacyMatch couldn\'t be found.') {
		// 		console.log('right error');
		// 	} else {
		// 		console.log('wrong error', error.message);
		// 	}
		// }

		if (process.env.SERVER === 'Dev') {
			return await processIncompleteScores();
		}

		//Read the lastImport.json file
		let lastImport = JSON.parse(fs.readFileSync('./lastImport.json', 'utf-8'));

		let APItoken = process.env.OSUTOKENSV1.split('-')[parseInt(lastImport.matchId) % process.env.OSUTOKENSV1.split('-').length];

		const osuApi = new osu.Api(APItoken, {
			// baseUrl: sets the base api url (default: https://osu.ppy.sh/api)
			notFoundAsError: true, // Throw an error on not found instead of returning nothing. (default: true)
			completeScores: false, // When fetching scores also fetch the beatmap they are for (Allows getting accuracy) (default: false)
			parseNumeric: false // Parse numeric values into numbers/floats, excluding ids
		});

		// console.log('Using API token index:', parseInt(lastImport.matchId) % process.env.OSUTOKENSV1.split('-').length);

		osuApiRequests.inc();
		// console.log('Fetching match with ID:', lastImport.matchId);
		await Promise.race([
			new Promise(resolve => setTimeout(() => resolve('timeout'), 15 * 60 * 1000)),
			osuApi.getMatch({ mp: lastImport.matchId })
				.then(async (match) => {
					// console.log('Match found:', match.name, 'with ID:', match.id);
					lastImport.lastMatchFound = lastImport.matchId;

					timeBehindMatchCreation.set(Math.floor((Date.now() - Date.parse(match.raw_start)) / 1000));

					let sixHoursAgo = new Date();
					sixHoursAgo.setUTCHours(sixHoursAgo.getUTCHours() - 6);

					let fiveMinutesAgo = new Date();
					fiveMinutesAgo.setUTCMinutes(fiveMinutesAgo.getUTCMinutes() - 5);
					if (match.raw_end || Date.parse(match.raw_start) < sixHoursAgo) {
						if (match.name.toLowerCase().match(/.+:.+vs.+/g)) {
							// console.log('Match ended or started over 6 hours ago, saving scores and importing match:', match.name);
							await saveOsuMultiScores(match);
							// console.log('Match saved, adding import task to queue for match:', match.name);
							let now = new Date();
							let minutesBehindToday = parseInt((now.getTime() - Date.parse(match.raw_start)) / 1000 / 60) % 60;
							let hoursBehindToday = parseInt((now.getTime() - Date.parse(match.raw_start)) / 1000 / 60 / 60) % 24;
							let daysBehindToday = parseInt((now.getTime() - Date.parse(match.raw_start)) / 1000 / 60 / 60 / 24);

							await DBElitebotixProcessQueue.create({
								guildId: 'None',
								task: 'messageChannel',
								additions: `${process.env.IMPORTMATCHLOG};<https://osu.ppy.sh/mp/${lastImport.matchId}> ${daysBehindToday}d ${hoursBehindToday}h ${minutesBehindToday}m \`${match.name}\` done`,
								priority: 1,
								date: new Date()
							});
							// console.log('Import task added to queue for match:', match.name);
						}

						//Go next if match found and ended / too long going already
						lastImport.matchId = lastImport.matchId + 1;

						//Create the lastImport.json file
						fs.writeFileSync('./lastImport.json', JSON.stringify(lastImport, null, 2), 'utf-8');
						// console.log('Match ended or started over 6 hours ago, going next match:', lastImport.matchId);
						return;
					} else if (Date.parse(match.raw_start) < fiveMinutesAgo) {
						if (match.name.toLowerCase().match(/.+:.+vs.+/g)) {
							// console.log('Match started over 5 minutes ago, saving scores and importing match:', match.name);
							await saveOsuMultiScores(match);
							let date = new Date();
							date.setUTCMinutes(date.getUTCMinutes() + 5);

							// console.log('Match saved, adding import task to queue for match:', match.name, 'with execution time of:', date);
							await DBElitebotixProcessQueue.create({
								guildId: 'None',
								task: 'importMatch',
								additions: `${lastImport.matchId};1;${Date.parse(match.raw_start)};${match.name}`,
								priority: 1,
								date: date
							});
							// console.log('Import task added to queue for match:', match.name, 'with execution time of:', date);

							await DBElitebotixProcessQueue.create({
								guildId: 'none',
								task: 'updateCurrentMatches',
								date: new Date(),
								priority: 0
							});
							// console.log('Update current matches task added to queue for match:', match.name);
						}

						//Go next if match found and ended / too long going already
						lastImport.matchId = lastImport.matchId + 1;

						//Create the lastImport.json file
						fs.writeFileSync('./lastImport.json', JSON.stringify(lastImport, null, 2), 'utf-8');
						// console.log('Match started over 5 minutes ago, going next match:', lastImport.matchId);
						return;
					}

					// console.log('Match found but not ended, checking for incomplete scores and saving match if needed:', match.name);
					return await processIncompleteScores();
				})
				.catch(async (err) => {
					// console.log('Error fetching match:', err.message, `for match ID: ${lastImport.matchId}`);
					if (err.message === 'Not found') {
						//Fallback in case we got ahead of the matches
						if (lastImport.lastMatchFound < lastImport.matchId - 100) {
							lastImport.matchId = lastImport.lastMatchFound;
							// eslint-disable-next-line no-console
							console.log('Match not found for 100 matches in a row, going back to last match found:', lastImport.matchId);
						} else {
							//Go next if match not found
							lastImport.matchId = lastImport.matchId + 1;
						}

						// console.log('Match not found, going next match:', lastImport.matchId);
						//Create the lastImport.json file
						fs.writeFileSync('./lastImport.json', JSON.stringify(lastImport, null, 2), 'utf-8');
						// console.log('Match not found, going next match; written into JSON:', lastImport.matchId);
						return;
					} else {
						// console.log('Error fetching match, trying to check if match is over 24 hours long or if there is an API issue:', err.message, `for match ID: ${lastImport.matchId}`);
						try {
							// Check using node fetch
							//const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));
							osuApiRequestsV2.inc();
							let matchResponse = await getOsuMatchV2({ client: process, matchId: lastImport.matchId });
							if (Date.parse(matchResponse.events[matchResponse.events.length - 1].timestamp) - Date.parse(matchResponse.match.start_time) > 86400000) {
								//Go next if over 24 hours long game
								lastImport.matchId = lastImport.matchId + 1;

								//Create the lastImport.json file
								// console.log('Match over 24 hours long, going next match:', lastImport.matchId);
								fs.writeFileSync('./lastImport.json', JSON.stringify(lastImport, null, 2), 'utf-8');
								// console.log('Match over 24 hours long, going next match; written into JSON:', lastImport.matchId);
								return;
							} else {
								return;
							}
						} catch (error) {
							console.error(error, `API Key Index ${parseInt(lastImport.matchId) % process.env.OSUTOKENSV1.split('-').length} going same saveMultiMatches.js https://osu.ppy.sh/community/matches/${parseInt(lastImport.matchId)}`);
							//Go same if error
							//Return after 5 minutes
							await new Promise(resolve => setTimeout(resolve, 5 * 60 * 1000));
							return;
						}
					}
				})
		]).then(async (result) => {
			if (result === 'timeout') {
				// eslint-disable-next-line no-console
				console.log('API call timed out for match ID:', lastImport.matchId);
				await new Promise(resolve => setTimeout(resolve, 5 * 60 * 1000));
			}
		});
	},
};