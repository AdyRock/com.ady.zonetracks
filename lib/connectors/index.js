'use strict';

const CONNECTION_METHOD_MQTT = 'mqtt';
const CONNECTION_METHOD_HTTP = 'http';

/**
 * Builds the connector matching the app's currently configured connection method.
 * @param {import('homey').default} homey The Homey app instance.
 * @returns {MqttConnector|HttpConnector}
 */
function createConnector(homey)
{
	const method = homey.settings.get('connectionMethod') || CONNECTION_METHOD_HTTP;

	if (method === CONNECTION_METHOD_MQTT)
	{
		// eslint-disable-next-line global-require
		const MqttConnector = require('./MqttConnector');
		return new MqttConnector(homey, {
			brokerUrl: homey.settings.get('mqttBrokerUrl'),
			port: homey.settings.get('mqttPort'),
			username: homey.settings.get('mqttUsername'),
			password: homey.settings.get('mqttPassword'),
			useTls: Boolean(homey.settings.get('mqttUseTls')),
			caCert: homey.settings.get('mqttCaCert'),
			allowSelfSigned: Boolean(homey.settings.get('mqttAllowSelfSigned')),
		});
	}

	// eslint-disable-next-line global-require
	const HttpConnector = require('./HttpConnector');
	return new HttpConnector(homey);
}

module.exports = {
	createConnector,
	CONNECTION_METHOD_MQTT,
	CONNECTION_METHOD_HTTP,
};
