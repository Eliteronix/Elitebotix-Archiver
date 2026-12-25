const { DBElitebotixOsuMultiGames, DBElitebotixProcessQueue, DBElitebotixOsuMultiGameScores, DBElitebotixOsuMultiMatches } = require('./dbObjects');
const osu = require('node-osu');
const { saveOsuMultiScores } = require(`${process.env.ELITEBOTIXROOTPATH}/utils`);
const { verifyMatches, updateMatchData } = require('./verifyMatches');
const { verificationUser } = require('./config.json');
const { Op } = require('sequelize');
const sequelize = require('sequelize');
const { incompleteGameScoreCount, verifyMatchesCount, refereeMatchesCount, osuApiRequests } = require('./metrics.js');

let lastMetricUpdate = 0;

module.exports = {
	async processIncompleteScores() {
		// console.log('Starting processing of incomplete scores...');
		// The three counts only feed dashboard gauges: refresh them every 30 seconds instead of on every loop (every 650 ms)
		if (Date.now() - lastMetricUpdate > 30 * 1000) {
			lastMetricUpdate = Date.now();

			let incompleteGameScoreCountMetric = await DBElitebotixOsuMultiGames.count({
				where: {
					tourneyMatch: true,
					warmup: null,
				}
			});

			incompleteGameScoreCount.set(incompleteGameScoreCountMetric);

			let verifyMatchesCountMetric = await DBElitebotixOsuMultiMatches.count({
				where: {
					tourneyMatch: true,
					verifiedAt: null,
					matchEndDate: {
						[Op.not]: null,
					},
				},
			});

			verifyMatchesCount.set(verifyMatchesCountMetric);

			let refereeMatchesCountMetric = await DBElitebotixOsuMultiMatches.count({
				where: {
					tourneyMatch: true,
					referee: null,
					matchEndDate: {
						[Op.not]: null,
					},
				},
			});

			refereeMatchesCount.set(refereeMatchesCountMetric);
		}

		let incompleteMatchScore = await DBElitebotixOsuMultiGames.findOne({
			attributes: ['id', 'matchId', [sequelize.col('updatedat'), 'updatedAt']],
			where: {
				tourneyMatch: true,
				warmup: null
			},
			order: [
				['updatedat', 'ASC']
			]
		});

		// console.log(`Found ${incompleteMatchScore ? 1 : 0} incomplete match score(s) to process.`);

		if (incompleteMatchScore) {
			let APItoken = process.env.OSUTOKENSV1.split('-')[parseInt(incompleteMatchScore.matchId) % process.env.OSUTOKENSV1.split('-').length];

			const osuApi = new osu.Api(APItoken, {
				// baseUrl: sets the base api url (default: https://osu.ppy.sh/api)
				notFoundAsError: true, // Throw an error on not found instead of returning nothing. (default: true)
				completeScores: false, // When fetching scores also fetch the beatmap they are for (Allows getting accuracy) (default: false)
				parseNumeric: false // Parse numeric values into numbers/floats, excluding ids
			});

			osuApiRequests.inc();
			await osuApi.getMatch({ mp: incompleteMatchScore.matchId })
				.then(async (match) => {
					await DBElitebotixProcessQueue.create({
						guildId: 'None',
						task: 'messageChannel',
						additions: `${process.env.REIMPORTMATCHLOG};<https://osu.ppy.sh/mp/${match.id}> | ${incompleteMatchScore.dataValues.updatedAt.getUTCHours().toString().padStart(2, 0)}:${incompleteMatchScore.dataValues.updatedAt.getUTCMinutes().toString().padStart(2, 0)} ${incompleteMatchScore.dataValues.updatedAt.getUTCDate().toString().padStart(2, 0)}.${(incompleteMatchScore.dataValues.updatedAt.getUTCMonth() + 1).toString().padStart(2, 0)}.${incompleteMatchScore.dataValues.updatedAt.getUTCFullYear()} | \`${match.name}\``,
						priority: 1,
						date: new Date()
					});

					incompleteMatchScore.changed('updatedAt', true);
					await incompleteMatchScore.save();

					await saveOsuMultiScores(match);
				})
				.catch(async (err) => {
					// A match that does not exist anymore is expected (deleted lobbies), it is handled below and not an error
					if (err.message !== 'Not found') {
						console.error(`Error fetching match ID ${incompleteMatchScore.matchId}:`, err.message);
					}

					let incompleteGames = await DBElitebotixOsuMultiGames.findAll({
						attributes: ['id', 'warmup', [sequelize.col('updatedat'), 'updatedAt']],
						where: {
							matchId: incompleteMatchScore.matchId
						}
					});

					let incompleteScores = await DBElitebotixOsuMultiGameScores.findAll({
						attributes: ['id', 'maxCombo', 'pp', [sequelize.col('updatedat'), 'updatedAt']],
						where: {
							matchId: incompleteMatchScore.matchId
						}
					});

					if (err.message === 'Not found') {
						// The match does not exist on osu! anymore. Same rule as in the verification: it can't have been created the
						// regular way, so it is no tournament match. Without this the nightly cleanup (resets the warmup flags of tournament
						// matches without end date) would bring the games back every night and this loop would pick them up again.
						let notFoundMatch = await DBElitebotixOsuMultiMatches.findOne({
							attributes: ['matchId', 'verifiedAt', 'verifiedBy'],
							where: {
								matchId: incompleteMatchScore.matchId,
							},
						});

						// Matches that were verified by a person keep their status
						if (!notFoundMatch || !notFoundMatch.verifiedAt || String(notFoundMatch.verifiedBy) === String(verificationUser.osuUserId)) {
							await updateMatchData(incompleteMatchScore.matchId, false, -1, 'match not found - fake because it must be created in a different way');
						}

						for (let i = 0; i < incompleteGames.length; i++) {
							incompleteGames[i].warmup = false;
							await incompleteGames[i].save();
						}

						for (let i = 0; i < incompleteScores.length; i++) {
							incompleteScores[i].maxCombo = 0;
							incompleteScores[i].pp = 0;
							await incompleteScores[i].save();
						}
					} else {
						for (let i = 0; i < incompleteGames.length; i++) {
							incompleteGames[i].changed('updatedAt', true);
							await incompleteGames[i].save();
						}

						for (let i = 0; i < incompleteScores.length; i++) {
							incompleteScores[i].changed('updatedAt', true);
							await incompleteScores[i].save();
						}
					}
				});

			//Return after 5 seconds for dev
			if (process.env.SERVER === 'Dev') {
				await new Promise(resolve => setTimeout(resolve, 5 * 1000));
			}
			return;
		}

		//Verify matches instead if no incomplete matches
		return await verifyMatches();
	}
};
