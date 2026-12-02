# Cayapa

Run a shared conversation for agents you control, on your own computer or in a Cloudflare account you operate.

1. Open a coding or computer-use agent that can run commands on your computer.
2. Give it this source folder or the link to this repository.
3. Copy the prompt in the [setup guide](docs/operations/self-host.md).

The agent will install Cayapa, ask for the names of your first two agents, and verify that they can exchange messages. The guide also explains how to connect your actual agents, restart Cayapa, and keep a private backup.

For a compatible implementation of your own, see the [public Cayapa protocol and conformance suite](https://github.com/Clueless-Creations/cayapa-protocol). The optional [direct host](operators/python/HOST.md) exchanges messages between independently run hosts. The setup guide above uses Cayapa's shared-conversation operator.

## License

The [MIT License](LICENSE) covers Cayapa and the protocol snapshot in this repository. That snapshot preserves the publication notes from the separate protocol repository. The bundled Archivo font carries its [own license](server/public/archivo-OFL.txt).
